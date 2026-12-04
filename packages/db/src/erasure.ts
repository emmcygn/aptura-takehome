import { and, eq, inArray, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import { ERASED_EMAIL_DOMAIN } from './account-email.js';
import { appendEventRow } from './append-event.js';
import { eraseFakeProviderStates } from './erasure-fake-providers.js';
import type { Tx } from './client.js';
import { assertTransaction, lockUserRows } from './expert-lock.js';
import { newId } from './ids.js';
import {
  applications,
  assessmentAttempts,
  assessmentAttemptGrants,
  contracts,
  expertProfiles,
  files,
  isWorkerOwnedFileKey,
  identityVerifications,
  integritySignals,
  notes,
  notifications,
  offers,
  projectAssignments,
  projectCallInvitees,
  sessions,
  uploadObjects,
  users,
} from './schema/index.js';

export type EraseExpertOptions = {
  /** The ops user who approved the request; null when a scheduled job runs it. */
  actorUserId: string | null;
} & (
  | { keepSignedContracts?: true; approvedSignedContractIds?: never }
  | {
      keepSignedContracts: false;
      /** IDs of specific signed contracts whose holds ended. Reuse them across retries. */
      approvedSignedContractIds: readonly string[];
    }
);

export interface ErasureCoordination {
  /** Read-only discovery, before any user is locked. */
  discoverUsers?(tx: Pick<Tx, 'select' | 'selectDistinct'>): Promise<{
    update?: readonly string[];
    share?: readonly string[];
    keyShare?: readonly string[];
  }>;
  /** First erasure only, after user locks and validation and before core touches other rows. */
  beforeErase?(tx: Tx, actorUserId: string | null): Promise<void>;
  /** Inside the erasure transaction, after core data changes and before the audit event. */
  eraseModuleData?(tx: Tx): Promise<void>;
}

export interface EraseExpertResult {
  /** Caller-owned pending tombstone keys. Delete after commit and upload expiry, then acknowledge the purge. */
  storageKeys: string[];
  /** Unfiled fake PDF keys already scheduled for the fake PDF worker. */
  fakePdfKeys: string[];
  /** Checks the identity vendor must be asked to delete on its side. */
  identityChecks: { provider: string; providerReference: string }[];
}

/**
 * Remove an expert's personal data from every core table, keeping the rows so
 * history, counts and foreign keys stay intact.
 *
 * Needs a READ COMMITTED transaction, so it is all or nothing and sees every
 * row written before it got the lock. Erase one expert per transaction and
 * call this before locking or writing any non-user rows. It locks the expert
 * and event actor in ID order. It waits for this expert's active writers and
 * clears their data. Later writers are refused. Delete returned objects only
 * from committed tombstones after every upload grant for the file has expired.
 * After success, set `purged_at` only where it is still null.
 *
 * `events` is not touched: it is append-only, so whatever a payload holds
 * stays. Nothing in the database keeps personal data out of payloads; the
 * API's `recordEvent` does. One `user.erased` event is added.
 *
 * Feature teams scrub their data through eraseModuleData in the same transaction.
 */
export async function eraseExpertPersonalData(
  tx: Tx,
  requestedExpertId: string,
  options: EraseExpertOptions,
  coordination?: ErasureCoordination,
): Promise<EraseExpertResult> {
  return eraseCoreExpertPersonalData(
    tx,
    requestedExpertId,
    options,
    {
      eraseProviderStates: eraseFakeProviderStates,
      async eraseGrantDetails(tx, expertId) {
        await tx
          .update(assessmentAttemptGrants)
          .set({ reason: null, inputHash: null })
          .where(
            and(
              eq(assessmentAttemptGrants.expertId, expertId),
              isNotNull(assessmentAttemptGrants.reason),
            ),
          );
      },
      async eraseCallInvitees(tx, expertId) {
        const [state] = await tx.execute<{ exists: boolean }>(sql`
          SELECT to_regclass('public.project_call_invitees') IS NOT NULL AS exists
        `);
        if (state?.exists) {
          await tx.delete(projectCallInvitees).where(eq(projectCallInvitees.expertId, expertId));
        }
      },
    },
    coordination,
  );
}

/** Historical upgrade fixtures use the core path before platform tables exist. */
export async function eraseCoreExpertPersonalData(
  tx: Tx,
  requestedExpertId: string,
  options: EraseExpertOptions,
  additionalErasure?: {
    eraseProviderStates: typeof eraseFakeProviderStates;
    eraseGrantDetails(tx: Tx, expertId: string): Promise<void>;
    eraseCallInvitees?(tx: Tx, expertId: string): Promise<void>;
  },
  coordination?: ErasureCoordination,
): Promise<EraseExpertResult> {
  assertTransaction(tx);
  const approvedIds =
    options.keepSignedContracts === false ? options.approvedSignedContractIds : [];
  if (!Array.isArray(approvedIds)) throw new Error('Invalid approved signed contract IDs');
  const approved = new Set<string>();
  for (const id of approvedIds) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error('Invalid approved signed contract IDs');
    }
    approved.add(id.toLowerCase());
  }
  const actorIds = options.actorUserId === null ? [] : [options.actorUserId];
  const planned = await coordination?.discoverUsers?.(tx);
  const usersById = await lockUserRows(
    tx,
    [requestedExpertId, ...(planned?.update ?? [])],
    [...actorIds, ...(planned?.keyShare ?? [])],
    planned?.share,
  );
  for (const id of [
    ...(planned?.update ?? []),
    ...(planned?.share ?? []),
    ...(planned?.keyShare ?? []),
  ]) {
    if (!usersById.has(id.toLowerCase())) throw new Error('A referenced user does not exist');
  }
  const expert = usersById.get(requestedExpertId.toLowerCase());
  if (expert?.role !== 'expert') throw new Error('No expert with the requested ID');
  for (const actorId of actorIds) {
    if (usersById.get(actorId.toLowerCase())?.role !== 'ops')
      throw new Error('Invalid erasure actor');
  }
  const expertId = expert.id;
  const [settings] = await tx.execute<{ isolation: string }>(
    sql`SELECT current_setting('transaction_isolation') AS isolation`,
  );
  if (settings?.isolation !== 'read committed' && settings?.isolation !== 'read uncommitted') {
    throw new Error('Erasure must run at READ COMMITTED to see rows committed while it waited');
  }

  if (expert.anonymizedAt === null) await coordination?.beforeErase?.(tx, options.actorUserId);

  await tx
    .update(users)
    .set({
      // No "+": normalize_email drops a +tag, which would give every erased
      // user the same email_normalized and flag them as duplicates of each other.
      email: `erased-${expertId}${ERASED_EMAIL_DOMAIN}`,
      fullName: 'Erased user',
      passwordHash: '!erased',
      status: 'deactivated',
      // A second run (legal hold lifted) keeps the original date.
      anonymizedAt: sql`coalesce(${users.anonymizedAt}, now())`,
    })
    .where(eq(users.id, expertId));

  await tx
    .update(expertProfiles)
    .set({
      legalName: null,
      phone: null,
      countryCode: null,
      timezone: null,
      linkedinUrl: null,
      headline: null,
      summary: null,
      yearsExperience: null,
      skills: [],
      domains: [],
      hourlyRateMinor: null,
      rateCurrency: null,
      weeklyHoursAvailable: null,
      poolStatus: 'blocked',
      cvFileId: null,
      parsedCv: null,
      parsedCvAt: null,
      embedding: null,
      embeddingModel: null,
      embeddedAt: null,
    })
    .where(eq(expertProfiles.userId, expertId));

  const applicationIds = (
    await tx
      .update(applications)
      .set({ declineReason: null })
      .where(eq(applications.expertId, expertId))
      .returning({ id: applications.id })
  ).map((row) => row.id);
  if (applicationIds.length > 0) {
    await tx
      .update(offers)
      .set({ message: null })
      .where(inArray(offers.applicationId, applicationIds));
  }

  // Lock existing contracts before the files they may reference. The users
  // lock excludes new signing transactions, including inserts.
  const lockedContracts = await tx
    .select({ id: contracts.id })
    .from(contracts)
    .where(eq(contracts.expertId, expertId))
    .orderBy(contracts.id)
    .for('no key update');
  await tx
    .update(contracts)
    .set({ mergeData: {}, signerName: null, signerIp: null, voidReason: null })
    .where(and(eq(contracts.expertId, expertId), isNull(contracts.signedAt)));
  const approvedLockedIds = lockedContracts.filter(({ id }) => approved.has(id));
  if (approvedLockedIds.length > 0) {
    await tx.execute(sql`
      SELECT public.clear_signed_contract_personal_data(
        ${expertId}::uuid,
        ARRAY[${sql.join(
          approvedLockedIds.map(({ id }) => sql`${id}::uuid`),
          sql`, `,
        )}]::uuid[]
      )
    `);
  }

  // Link writers take locks on these files. Check references in a separate
  // statement so READ COMMITTED sees a link committed while we waited here.
  await tx
    .select({ id: files.id })
    .from(files)
    .where(eq(files.ownerUserId, expertId))
    .orderBy(files.id)
    .for('update');
  const remainsHeld = and(isNotNull(contracts.signedAt), isNull(contracts.holdReleasedAt));
  const heldPdf = tx
    .select({ id: contracts.id })
    .from(contracts)
    .where(and(eq(contracts.signedFileId, files.id), remainsHeld));
  const linkedCv = tx
    .select({ id: expertProfiles.userId })
    .from(expertProfiles)
    .where(eq(expertProfiles.cvFileId, files.id));
  const managedUpload = tx
    .select({ key: uploadObjects.storageKey })
    .from(uploadObjects)
    .where(and(eq(uploadObjects.fileId, files.id), eq(uploadObjects.storageKey, files.storageKey)));
  const erasedFiles = await tx
    .update(files)
    .set({
      deletedAt: sql`coalesce(${files.deletedAt}, now())`,
      originalFilename: null,
      sha256: null,
    })
    .where(and(eq(files.ownerUserId, expertId), notExists(heldPdf), notExists(linkedCv)))
    .returning({
      storageKey: files.storageKey,
      purgedAt: files.purgedAt,
      callerOwned: (additionalErasure === undefined
        ? sql`true`
        : sql`NOT (${isWorkerOwnedFileKey()}) AND NOT EXISTS (${managedUpload})`
      ).mapWith(Boolean),
    });

  await tx
    .update(notes)
    .set({ body: '', deletedAt: sql`coalesce(${notes.deletedAt}, now())` })
    .where(eq(notes.expertId, expertId));

  await tx
    .update(assessmentAttempts)
    .set({ responses: {}, grading: null })
    .where(eq(assessmentAttempts.expertId, expertId));

  await additionalErasure?.eraseGrantDetails(tx, expertId);

  const identityChecks = await tx
    .update(identityVerifications)
    .set({ documentType: null, documentCountry: null, failureReason: null, resultSummary: null })
    .where(eq(identityVerifications.expertId, expertId))
    .returning({
      provider: identityVerifications.provider,
      providerReference: identityVerifications.providerReference,
    });

  // A signal can belong to two experts, so two erasures can need the same rows.
  // Lock them in id order: they then wait for each other instead of deadlocking.
  const namesExpert = or(
    eq(integritySignals.expertId, expertId),
    eq(integritySignals.relatedExpertId, expertId),
  );
  await tx
    .select({ id: integritySignals.id })
    .from(integritySignals)
    .where(namesExpert)
    .orderBy(integritySignals.id)
    .for('no key update');
  await tx.update(integritySignals).set({ evidence: {}, resolutionNote: null }).where(namesExpert);

  await tx
    .update(projectAssignments)
    .set({ removalNote: null, roleTitle: null })
    .where(eq(projectAssignments.expertId, expertId));

  // Call attendance is operational rather than historical; remove the link entirely.
  await additionalErasure?.eraseCallInvitees?.(tx, expertId);

  await tx.delete(sessions).where(eq(sessions.userId, expertId));

  const fakePdfKeys = (await additionalErasure?.eraseProviderStates(tx, expertId)) ?? [];

  await coordination?.eraseModuleData?.(tx);

  const [held] = await tx.execute<{ kept: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM ${contracts}
    WHERE ${and(eq(contracts.expertId, expertId), isNotNull(contracts.signedFileId), remainsHeld)}
  ) AS kept`);
  if (expert.anonymizedAt === null)
    await appendEventRow(tx, {
      id: newId(),
      actorUserId: options.actorUserId,
      actorRole: options.actorUserId === null ? 'system' : 'ops',
      type: 'user.erased',
      subjectType: 'user',
      subjectId: expertId,
      expertId,
      payload: { keptSignedContracts: held?.kept === true },
    });

  await tx.delete(notifications).where(eq(notifications.recipientUserId, expertId));

  return {
    storageKeys: erasedFiles
      .filter((file) => file.purgedAt === null && file.callerOwned)
      .map((file) => file.storageKey),
    fakePdfKeys,
    identityChecks,
  };
}
