import {
  contracts,
  expertProfiles,
  fakeProviderStates,
  fakeOperations,
  files,
  fakePdfArtifacts,
  ExpertErasedError,
  lockExpertForPersonalData,
  lockUserRows,
  newId,
  identityVerifications,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { FAKE_PDF_RESERVATION_MS, type FakeStateStore, type FakePdfClaim } from '@aptura/ports';
import { and, eq, gt, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { retryableTransaction } from '../transaction.js';

const pdfCleanupLease = sql`clock_timestamp() + interval '5 minutes'`;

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

  async create(ref: string, value: unknown): Promise<unknown> {
    const result = await retryableTransaction(this.db, async (tx) => {
      const expertId = await findOwner(tx, ref, value);
      if (expertId === undefined) return { value: (await readState(tx, ref))?.value };
      try {
        if (!(await lockActiveExpert(tx, expertId, true))) {
          const existing = await readState(tx, ref);
          return { value: existing?.expertId === expertId ? undefined : existing?.value };
        }
      } catch (error) {
        if (!(error instanceof ExpertErasedError)) throw error;
        // An erased owner can fence a late create without saving any input.
        await reserveOperation(tx, ref);
        const existing = await readState(tx, ref);
        return existing === undefined ? { error } : { value: existing.value };
      }
      const envelope = envelopeState.safeParse(value);
      if (envelope.success) {
        const [contract] = await tx
          .select({ status: contracts.status })
          .from(contracts)
          .where(and(eq(contracts.id, envelope.data.contractId), eq(contracts.expertId, expertId)))
          .for('no key update');
        if (contract?.status !== 'draft' && contract?.status !== 'sent') {
          return { value: (await readState(tx, ref))?.value };
        }
      }
      const created = await reserveOperation(tx, ref);
      // INSERT waited for any uncommitted operation. READ COMMITTED sees its state
      // in the next statement, if it still has any.
      const existing = await readState(tx, ref);
      if (!created || existing !== undefined) return { value: existing?.value };
      await tx.insert(fakeProviderStates).values({ ref, expertId, value });
      return { value };
    });
    if (result.error !== undefined) throw result.error;
    return result.value;
  }

  async cleanup(ref: string, _retainPdfKey: string | null): Promise<FakePdfClaim[]> {
    for (;;) {
      const keys = await retryableTransaction(this.db, async (tx) => {
        const row = await readState(tx, ref);
        if (row === undefined) {
          await reserveOperation(tx, ref);
          // A creator may have won the insert race. Restart before taking its user lock.
          if ((await readState(tx, ref)) !== undefined) return undefined;
          return fenceArtifacts(tx, ref);
        }

        // Cleanup is also allowed for inactive and anonymized owners.
        await lockUserRows(tx, [row.expertId], []);
        await reserveOperation(tx, ref);
        const [removed] = await tx
          .delete(fakeProviderStates)
          .where(
            and(eq(fakeProviderStates.ref, ref), eq(fakeProviderStates.expertId, row.expertId)),
          )
          .returning({ value: fakeProviderStates.value });
        const envelope = envelopeState.safeParse(removed?.value);
        const signedKey = envelope.success ? envelope.data.signedPdfKey : undefined;
        if (signedKey?.startsWith('document/contracts/') === true) {
          // The database decides which keys belong to files. Even a deleted file
          // remains under the file tombstone/hold policy.
          const [file] = await tx
            .select({ id: files.id })
            .from(files)
            .where(eq(files.storageKey, signedKey));
          if (file === undefined) {
            await tx
              .insert(fakePdfArtifacts)
              .values({
                storageKey: signedKey,
                cleanupRef: ref,
                uploadUntil: sql`clock_timestamp()`,
                nextCleanupAt: sql`clock_timestamp()`,
                canPromote: false,
                retryDelete: false,
              })
              .onConflictDoNothing();
          }
        }
        return fenceArtifacts(tx, ref);
      });
      if (keys !== undefined) return keys;
    }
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

  async abandonArtifact(
    ref: string,
    key: string,
    uploadSettled = false,
  ): Promise<FakePdfClaim | null> {
    const token = newId();
    const [updated] = await this.db
      .update(fakePdfArtifacts)
      .set({
        canPromote: false,
        ...(uploadSettled
          ? {
              cleanupRef: ref,
              envelopeRef: null,
              retryDelete: false,
              cleanupToken: token,
              nextCleanupAt: pdfCleanupLease,
            }
          : {}),
      })
      .where(
        and(
          eq(fakePdfArtifacts.storageKey, key),
          uploadSettled ? cleanupAvailable(ref) : eq(fakePdfArtifacts.envelopeRef, ref),
        ),
      )
      .returning({ key: fakePdfArtifacts.storageKey });
    if (uploadSettled && updated === undefined) {
      // An erasure/worker claim can win while the PUT is completing. Record the
      // definite reply without touching its token or lease; its next probe ends it.
      await this.db
        .update(fakePdfArtifacts)
        .set({
          retryDelete: false,
          nextCleanupAt: sql`coalesce(${fakePdfArtifacts.nextCleanupAt}, clock_timestamp())`,
        })
        .where(and(eq(fakePdfArtifacts.storageKey, key), eq(fakePdfArtifacts.cleanupRef, ref)));
    }
    return updated !== undefined && uploadSettled ? { key, token, unknownPut: false } : null;
  }

  extendArtifactClaim(claim: FakePdfClaim): Promise<boolean> {
    return extendPdfArtifactClaim(this.db, claim);
  }

  releaseArtifact(claim: FakePdfClaim, deleted = true): Promise<void> {
    return finishPdfArtifactClaim(this.db, claim, deleted);
  }
}

function cleanupAvailable(ref: string) {
  return or(
    eq(fakePdfArtifacts.envelopeRef, ref),
    and(
      eq(fakePdfArtifacts.cleanupRef, ref),
      sql`${fakePdfArtifacts.nextCleanupAt} <= clock_timestamp()`,
    ),
  );
}

function holdsClaim({ key, token }: FakePdfClaim) {
  return and(
    eq(fakePdfArtifacts.storageKey, key),
    eq(fakePdfArtifacts.cleanupToken, token),
    gt(fakePdfArtifacts.nextCleanupAt, sql`clock_timestamp()`),
  );
}

export async function extendPdfArtifactClaim(db: Db | Tx, claim: FakePdfClaim): Promise<boolean> {
  const [updated] = await db
    .update(fakePdfArtifacts)
    .set({ nextCleanupAt: pdfCleanupLease })
    .where(holdsClaim(claim))
    .returning({ key: fakePdfArtifacts.storageKey });
  return updated !== undefined;
}

export async function finishPdfArtifactClaim(
  db: Db | Tx,
  claim: FakePdfClaim,
  deleted: boolean,
): Promise<void> {
  if (!deleted) {
    await db
      .update(fakePdfArtifacts)
      .set({ cleanupToken: null, nextCleanupAt: sql`clock_timestamp()` })
      .where(holdsClaim(claim));
    return;
  }
  if (!claim.unknownPut) {
    await db.delete(fakePdfArtifacts).where(holdsClaim(claim));
    return;
  }
  // A definite PUT reply during HEAD requires one more probe. Otherwise an
  // empty HEAD could have run just before the completed write appeared.
  await db
    .update(fakePdfArtifacts)
    .set({
      cleanupToken: null,
      nextCleanupAt: sql`CASE
        WHEN NOT ${fakePdfArtifacts.retryDelete} THEN clock_timestamp()
        WHEN ${fakePdfArtifacts.uploadUntil} > clock_timestamp() THEN ${fakePdfArtifacts.uploadUntil}
        WHEN ${fakePdfArtifacts.cleanupAttempts} = 0 THEN clock_timestamp() + interval '1 minute'
        WHEN ${fakePdfArtifacts.cleanupAttempts} = 1 THEN clock_timestamp() + interval '5 minutes'
        WHEN ${fakePdfArtifacts.cleanupAttempts} = 2 THEN clock_timestamp() + interval '30 minutes'
        WHEN ${fakePdfArtifacts.cleanupAttempts} = 3 THEN clock_timestamp() + interval '60 minutes'
        ELSE NULL END`,
      cleanupAttempts: sql`${fakePdfArtifacts.cleanupAttempts} +
      CASE WHEN ${fakePdfArtifacts.uploadUntil} > clock_timestamp() THEN 0 ELSE 1 END`,
    })
    .where(holdsClaim(claim));
}

async function reserveOperation(tx: Tx, ref: string): Promise<boolean> {
  const rows = await tx.insert(fakeOperations).values({ ref }).onConflictDoNothing().returning({
    ref: fakeOperations.ref,
  });
  return rows.length > 0;
}

async function fenceArtifacts(tx: Tx, ref: string): Promise<FakePdfClaim[]> {
  const filed = tx
    .select({ id: files.id })
    .from(files)
    .where(eq(files.storageKey, fakePdfArtifacts.storageKey));
  return tx
    .update(fakePdfArtifacts)
    .set({
      canPromote: false,
      cleanupRef: ref,
      envelopeRef: null,
      cleanupToken: sql`gen_random_uuid()`,
      nextCleanupAt: pdfCleanupLease,
    })
    .where(and(cleanupAvailable(ref), notExists(filed)))
    .returning({
      key: fakePdfArtifacts.storageKey,
      token: sql<string>`${fakePdfArtifacts.cleanupToken}`,
      unknownPut: fakePdfArtifacts.retryDelete,
    });
}

async function readState(db: Db | Tx, ref: string, forWrite = false) {
  const query = db
    .select({ value: fakeProviderStates.value, expertId: fakeProviderStates.expertId })
    .from(fakeProviderStates)
    .where(eq(fakeProviderStates.ref, ref));
  const [row] = await (forWrite ? query.for('no key update') : query);
  return row;
}

/**
 * Reads, answers and the PDFs they reserve also need an expert who isn't blocked.
 * This is the same rule as onboarding's `checkAccount`, so change them together.
 * It's checked under the user lock, so a block can't be saved in between.
 */
async function lockActiveExpert(tx: Tx, expertId: string, creating = false): Promise<boolean> {
  try {
    await lockExpertForPersonalData(tx, expertId);
  } catch (error) {
    if (!creating && error instanceof ExpertErasedError) return false;
    throw error;
  }
  const [row] = await tx
    .select({ status: users.status, pool: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  return row?.status === 'active' && (creating || row.pool !== 'blocked');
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

/**
 * The saved state, if this expert owns it and can use it now. Otherwise
 * undefined, as if it didn't exist. The account, its linked work and the state
 * are all read under the user lock, so use this exact value. Don't read it again.
 */
export function readAllowedFakeState(
  db: Db,
  ref: string,
  expertId: string,
  kind: 'identity' | 'esign',
): Promise<unknown> {
  if (!ref.startsWith(kind === 'identity' ? 'fake-idv-' : 'fake-env-')) {
    return Promise.resolve(undefined);
  }
  return retryableTransaction(db, async (tx) => {
    if (!(await lockActiveExpert(tx, expertId))) return undefined;
    const row = await readState(tx, ref);
    return row?.expertId === expertId && (await linkedParent(tx, ref, row, false))
      ? row.value
      : undefined;
  });
}
