import {
  contracts,
  fakeProviderStates,
  fakePdfArtifacts,
  ExpertErasedError,
  lockExpertForPersonalData,
  identityVerifications,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { FAKE_PDF_RESERVATION_MS, type FakeStateStore } from '@aptura/ports';
import { and, eq, isNull, gt, sql } from 'drizzle-orm';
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
      if (expertId === undefined || !(await lockActiveExpert(tx, expertId, true))) {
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
          .for('key share');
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
      const current = await readState(tx, ref, true);
      if (current?.expertId !== row.expertId) return false;
      const envelope = envelopeState.safeParse(next);
      const key = envelope.success ? envelope.data.signedPdfKey : undefined;
      if (key !== undefined) {
        const [reservation] = await tx
          .select({ key: fakePdfArtifacts.storageKey })
          .from(fakePdfArtifacts)
          .where(
            and(
              eq(fakePdfArtifacts.storageKey, key),
              eq(fakePdfArtifacts.envelopeRef, ref),
              eq(fakePdfArtifacts.canPromote, true),
              gt(fakePdfArtifacts.uploadUntil, sql`clock_timestamp()`),
            ),
          )
          .for('update');
        if (reservation === undefined) return false;
      }
      const updated = await tx
        .update(fakeProviderStates)
        .set({ value: next })
        .where(
          and(
            eq(fakeProviderStates.ref, ref),
            eq(fakeProviderStates.expertId, row.expertId),
            sql`${fakeProviderStates.value} = ${JSON.stringify(expected)}::jsonb`,
          ),
        )
        .returning({ ref: fakeProviderStates.ref });
      if (updated.length === 0) return false;
      if (key !== undefined) {
        await tx.delete(fakePdfArtifacts).where(eq(fakePdfArtifacts.storageKey, key));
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
      const current = await readState(tx, ref, true);
      if (current?.expertId !== row.expertId) return false;
      const envelope = envelopeState.safeParse(current.value);
      if (!envelope.success || envelope.data.status !== 'sent') return false;
      const active = await tx
        .select({ key: fakePdfArtifacts.storageKey })
        .from(fakePdfArtifacts)
        .where(
          and(
            eq(fakePdfArtifacts.envelopeRef, ref),
            gt(fakePdfArtifacts.uploadUntil, sql`clock_timestamp()`),
          ),
        )
        .limit(16);
      if (active.length === 16) return false;

      await tx.insert(fakePdfArtifacts).values({
        storageKey: key,
        envelopeRef: ref,
        uploadUntil: sql`clock_timestamp() + make_interval(secs => ${FAKE_PDF_RESERVATION_MS / 1_000})`,
        nextCleanupAt: sql`clock_timestamp() + make_interval(secs => ${FAKE_PDF_RESERVATION_MS / 1_000 + 30})`,
        canPromote: true,
        retryDelete: true,
      });
      return true;
    });
  }

  async abandonArtifact(ref: string, key: string, uploadSettled = false): Promise<boolean> {
    const updated = await this.db
      .update(fakePdfArtifacts)
      .set({
        canPromote: false,
        ...(uploadSettled ? { envelopeRef: null, retryDelete: false } : {}),
      })
      .where(and(eq(fakePdfArtifacts.storageKey, key), eq(fakePdfArtifacts.envelopeRef, ref)))
      .returning({ key: fakePdfArtifacts.storageKey });
    return updated.length > 0;
  }

  async releaseArtifact(_ref: string, key: string): Promise<void> {
    await this.db
      .delete(fakePdfArtifacts)
      .where(
        and(
          eq(fakePdfArtifacts.storageKey, key),
          isNull(fakePdfArtifacts.envelopeRef),
          eq(fakePdfArtifacts.retryDelete, false),
        ),
      );
  }
}

async function readState(db: Db | Tx, ref: string, forWrite = false) {
  const query = db
    .select({ value: fakeProviderStates.value, expertId: fakeProviderStates.expertId })
    .from(fakeProviderStates)
    .where(eq(fakeProviderStates.ref, ref));
  const [row] = await (forWrite ? query.for('no key update') : query);
  return row;
}

async function lockActiveExpert(tx: Tx, expertId: string, creating = false): Promise<boolean> {
  try {
    await lockExpertForPersonalData(tx, expertId);
  } catch (error) {
    if (!creating && error instanceof ExpertErasedError) return false;
    throw error;
  }
  const [row] = await tx.select({ status: users.status }).from(users).where(eq(users.id, expertId));
  return row?.status === 'active';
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
    const [parent] = await (answer ? query.for('no key update') : query);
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
    const [parent] = await (answer ? query.for('no key update') : query);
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
