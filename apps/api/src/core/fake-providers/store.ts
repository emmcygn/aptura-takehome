import {
  contracts,
  fakeProviderStates,
  identityVerifications,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import type { FakeStateStore } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { retryableTransaction } from '../transaction.js';

const identityState = z.object({
  kind: z.literal('identity').optional(),
  expertId: z.uuid(),
  result: z.object({
    status: z.enum(['pending', 'approved', 'rejected']),
  }),
});
const envelopeState = z.object({
  kind: z.literal('esign').optional(),
  contractId: z.uuid(),
  status: z.enum(['sent', 'signed', 'declined']),
  signedPdfKey: z.string().optional(),
});

/** Fake provider state shared by every API and worker process. */
export class PgFakeStateStore implements FakeStateStore {
  constructor(private readonly db: Db) {}

  async get(ref: string): Promise<unknown> {
    return (await readState(this.db, ref))?.value;
  }

  async set(ref: string, value: unknown): Promise<void> {
    await retryableTransaction(this.db, async (tx) => {
      const expertId = await findOwner(tx, ref, value);
      if (expertId === undefined || !(await lockActiveExpert(tx, expertId))) {
        throw new Error(
          'fake provider state needs an owner: commit the contract before creating its envelope',
        );
      }
      // Creation precedes attaching the provider reference. Revalidate the
      // existing contract under lock without requiring a reference yet.
      const envelope = envelopeState.safeParse(value);
      if (envelope.success) {
        const [contract] = await tx
          .select({ id: contracts.id })
          .from(contracts)
          .where(and(eq(contracts.id, envelope.data.contractId), eq(contracts.expertId, expertId)))
          .for('update');
        if (contract === undefined) throw new Error('fake envelope needs an existing contract');
      }
      await tx.insert(fakeProviderStates).values({ ref, expertId, value });
    });
  }

  async replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
    return retryableTransaction(this.db, async (tx) => {
      const row = await readState(tx, ref);
      if (
        row === undefined ||
        !(await lockActiveExpert(tx, row.expertId)) ||
        !(await linkedParent(tx, ref, row, true))
      )
        return false;
      const envelope = envelopeState.safeParse(next);
      const key = envelope.success ? envelope.data.signedPdfKey : undefined;
      if (key !== undefined) {
        const reservation = await readState(tx, artifactRef(key));
        const artifact = artifactState.safeParse(reservation?.value);
        if (
          reservation?.expertId !== row.expertId ||
          !artifact.success ||
          artifact.data.discarded === true ||
          artifact.data.envelopeRef !== ref ||
          artifact.data.signedPdfKey !== key
        )
          return false;
      }
      const updated = await tx
        .update(fakeProviderStates)
        .set({ value: next })
        .where(
          and(
            eq(fakeProviderStates.ref, ref),
            sql`${fakeProviderStates.value} = ${JSON.stringify(expected)}::jsonb`,
          ),
        )
        .returning({ ref: fakeProviderStates.ref });
      if (updated.length === 0) return false;
      if (key !== undefined) {
        await tx.delete(fakeProviderStates).where(eq(fakeProviderStates.ref, artifactRef(key)));
      }
      return true;
    });
  }

  async reserveArtifact(ref: string, key: string): Promise<boolean> {
    return retryableTransaction(this.db, async (tx) => {
      const row = await readState(tx, ref);
      if (
        row === undefined ||
        !ref.startsWith('fake-env-') ||
        !(await lockActiveExpert(tx, row.expertId)) ||
        !(await linkedParent(tx, ref, row, true))
      )
        return false;
      const envelope = envelopeState.safeParse((await readState(tx, ref))?.value);
      if (!envelope.success || envelope.data.status !== 'sent') return false;
      const existing = await tx
        .select({ ref: fakeProviderStates.ref })
        .from(fakeProviderStates)
        .where(
          and(
            eq(fakeProviderStates.expertId, row.expertId),
            sql`${fakeProviderStates.value}->>'kind' = 'esign-artifact'`,
            sql`${fakeProviderStates.value}->>'envelopeRef' = ${ref}`,
          ),
        )
        .limit(16);
      if (existing.length === 16) return false;

      // The existing erasure helper collects signedPdfKey from every state
      // row and excludes filed PDFs. Reserve under its existing contract.
      await tx.insert(fakeProviderStates).values({
        ref: artifactRef(key),
        expertId: row.expertId,
        value: { kind: 'esign-artifact', envelopeRef: ref, signedPdfKey: key },
      });
      return true;
    });
  }

  async abandonArtifact(ref: string, key: string): Promise<boolean> {
    return retryableTransaction(this.db, async (tx) => {
      const reservationRef = artifactRef(key);
      const row = await readState(tx, reservationRef);
      if (row === undefined || !(await lockActiveExpert(tx, row.expertId))) return false;
      const artifact = artifactState.safeParse(row.value);
      if (
        !artifact.success ||
        artifact.data.envelopeRef !== ref ||
        artifact.data.signedPdfKey !== key
      ) {
        return false;
      }
      const updated = await tx
        .update(fakeProviderStates)
        .set({ value: { ...artifact.data, discarded: true } })
        .where(eq(fakeProviderStates.ref, reservationRef))
        .returning({ ref: fakeProviderStates.ref });
      return updated.length > 0;
    });
  }

  async releaseArtifact(ref: string, key: string): Promise<void> {
    await retryableTransaction(this.db, async (tx) => {
      const reservationRef = artifactRef(key);
      const row = await readState(tx, reservationRef);
      if (row === undefined || !(await lockActiveExpert(tx, row.expertId))) return;
      const artifact = artifactState.safeParse(row.value);
      if (
        artifact.success &&
        artifact.data.envelopeRef === ref &&
        artifact.data.signedPdfKey === key
      ) {
        await tx.delete(fakeProviderStates).where(eq(fakeProviderStates.ref, reservationRef));
      }
    });
  }
}

const artifactState = z.object({
  kind: z.literal('esign-artifact'),
  envelopeRef: z.string(),
  signedPdfKey: z.string(),
  discarded: z.boolean().optional(),
});
const artifactRef = (key: string) => `fake-artifact-${key}`;

async function readState(db: Db | Tx, ref: string) {
  const [row] = await db
    .select({ value: fakeProviderStates.value, expertId: fakeProviderStates.expertId })
    .from(fakeProviderStates)
    .where(eq(fakeProviderStates.ref, ref));
  return row;
}

async function lockActiveExpert(tx: Tx, expertId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: users.status, role: users.role })
    .from(users)
    .where(eq(users.id, expertId))
    .for('update');
  return row?.role === 'expert' && row.status === 'active';
}

async function findOwner(tx: Tx, ref: string, value: unknown): Promise<string | undefined> {
  if (ref.startsWith('fake-idv-')) {
    const identity = identityState.safeParse(value);
    return identity.success ? identity.data.expertId : undefined;
  }
  if (ref.startsWith('fake-env-')) {
    const envelope = envelopeState.safeParse(value);
    if (!envelope.success) return undefined;
    const [contract] = await tx
      .select({ expertId: contracts.expertId })
      .from(contracts)
      .where(eq(contracts.id, envelope.data.contractId));
    return contract?.expertId;
  }
  return undefined;
}

async function linkedParent(
  db: Db | Tx,
  ref: string,
  row: { expertId: string; value: unknown },
  answer: boolean,
): Promise<boolean> {
  if (ref.startsWith('fake-idv-')) {
    const identity = identityState.safeParse(row.value);
    if (!identity.success || identity.data.expertId !== row.expertId) return false;
    const query = db
      .select({
        status: identityVerifications.status,
        live: sql<boolean>`(${identityVerifications.expiresAt} IS NULL OR
        ${identityVerifications.expiresAt} > clock_timestamp())`,
      })
      .from(identityVerifications)
      .where(
        and(
          eq(identityVerifications.expertId, row.expertId),
          eq(identityVerifications.provider, 'fake'),
          eq(identityVerifications.providerReference, ref),
        ),
      );
    const [parent] = await (answer ? query.for('update') : query);
    if (parent?.status === 'pending') return parent.live;
    return !answer && parent !== undefined && parent.status === identity.data.result.status;
  }
  if (ref.startsWith('fake-env-')) {
    const envelope = envelopeState.safeParse(row.value);
    if (!envelope.success) return false;
    const query = db
      .select({ status: contracts.status })
      .from(contracts)
      .where(
        and(
          eq(contracts.id, envelope.data.contractId),
          eq(contracts.expertId, row.expertId),
          eq(contracts.esignProvider, 'fake'),
          eq(contracts.esignReference, ref),
        ),
      );
    const [parent] = await (answer ? query.for('update') : query);
    return (
      parent?.status === 'sent' ||
      (!answer && parent !== undefined && parent.status === envelope.data.status)
    );
  }
  return false;
}

export async function ownsLiveFakeState(
  db: Db,
  ref: string,
  expertId: string,
  kind: 'identity' | 'esign',
): Promise<boolean> {
  if (!ref.startsWith(kind === 'identity' ? 'fake-idv-' : 'fake-env-')) return false;
  const row = await readState(db, ref);
  return row?.expertId === expertId && (await linkedParent(db, ref, row, false));
}
