import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import type { Tx } from './client.js';
import { assertTransaction } from './expert-lock.js';
import { newId } from './ids.js';
import {
  applications,
  assessmentAttempts,
  contracts,
  events,
  expertProfiles,
  files,
  identityVerifications,
  integritySignals,
  notes,
  notifications,
  offers,
  projectAssignments,
  sessions,
  users,
} from './schema/index.js';

export interface EraseExpertOptions {
  /** The ops user who approved the request; null when a scheduled job runs it. */
  actorUserId: string | null;
  /**
   * Keep the personal data inside **signed** contracts (name, merge fields,
   * signer IP) and their PDF. Default true: a signed agreement is usually kept
   * under a legal obligation, which is an exemption from erasure. Pass false
   * once the retention period has ended.
   */
  keepSignedContracts?: boolean;
}

export interface EraseExpertResult {
  /** S3 objects to delete. Set `files.purged_at` when each one is gone. */
  storageKeys: string[];
  /** Checks the identity vendor must be asked to delete on its side. */
  identityChecks: { provider: string; providerReference: string }[];
}

/**
 * Remove an expert's personal data from every core table, keeping the rows so
 * history, counts and foreign keys stay intact.
 *
 * Needs a READ COMMITTED transaction, so it is all or nothing and sees every
 * row written before it got the lock. Make it the first statement that touches
 * the expert, and erase one expert per transaction. It waits for transactions
 * that are writing this expert's data, then clears what they wrote; later
 * writers are refused (see `lockExpertForPersonalData`). Delete the returned
 * S3 objects only after the transaction has committed.
 *
 * `events` is not touched: it is append-only, so whatever a payload holds
 * stays. Nothing in the database keeps personal data out of payloads; the
 * API's `recordEvent` does. One `user.erased` event is added.
 *
 * Feature teams: if your tables hold personal data, erase it in the same
 * transaction, right after calling this.
 */
export async function eraseExpertPersonalData(
  tx: Tx,
  expertId: string,
  options: EraseExpertOptions,
): Promise<EraseExpertResult> {
  assertTransaction(tx);
  const keepSigned = options.keepSignedContracts ?? true;

  // The shared per-expert lock, at its full strength from the start. Erasure
  // changes the email, which needs this strength anyway, and upgrading later
  // could deadlock with a transaction that took a weaker lock in between.
  const [locked] = await tx
    .select({ isolation: sql<string>`current_setting('transaction_isolation')` })
    .from(users)
    .where(and(eq(users.id, expertId), eq(users.role, 'expert')))
    .for('update');
  if (!locked) throw new Error(`No expert with id ${expertId}`);
  if (locked.isolation !== 'read committed' && locked.isolation !== 'read uncommitted') {
    throw new Error(
      `Erasure must run at READ COMMITTED, not ${locked.isolation}: ` +
        'an older snapshot would miss rows committed while it waited for the lock',
    );
  }

  await tx
    .update(users)
    .set({
      // No "+": normalize_email drops a +tag, which would give every erased
      // user the same email_normalized and flag them as duplicates of each other.
      email: `erased-${expertId}@erased.invalid`,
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

  const signedContract = and(
    eq(contracts.expertId, expertId),
    sql`${contracts.signedAt} IS NOT NULL`,
  );
  const heldFileIds = keepSigned
    ? (
        await tx.select({ id: contracts.signedFileId }).from(contracts).where(signedContract)
      ).flatMap((row) => (row.id === null ? [] : [row.id]))
    : [];
  const erasedFiles = await tx
    .update(files)
    .set({
      deletedAt: sql`coalesce(${files.deletedAt}, now())`,
      originalFilename: null,
      sha256: null,
    })
    .where(
      and(
        eq(files.ownerUserId, expertId),
        heldFileIds.length > 0 ? notInArray(files.id, heldFileIds) : undefined,
      ),
    )
    .returning({ storageKey: files.storageKey, purgedAt: files.purgedAt });

  await tx
    .update(contracts)
    .set({ mergeData: {}, signerName: null, signerIp: null, voidReason: null })
    .where(and(eq(contracts.expertId, expertId), isNull(contracts.signedAt)));
  if (!keepSigned) {
    // Signed contracts are frozen: only this database function may clear them.
    await tx.execute(sql`SELECT public.clear_signed_contract_personal_data(${expertId}::uuid)`);
  }

  await tx
    .update(notes)
    .set({ body: '', deletedAt: sql`coalesce(${notes.deletedAt}, now())` })
    .where(eq(notes.expertId, expertId));

  await tx
    .update(assessmentAttempts)
    .set({ responses: {}, grading: null })
    .where(eq(assessmentAttempts.expertId, expertId));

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
  await tx
    .update(projectAssignments)
    .set({ removalNote: null, roleTitle: null })
    .where(eq(projectAssignments.expertId, expertId));

  await tx.delete(sessions).where(eq(sessions.userId, expertId));
  await tx.delete(notifications).where(eq(notifications.recipientUserId, expertId));

  await tx.insert(events).values({
    id: newId(),
    actorUserId: options.actorUserId,
    actorRole: options.actorUserId === null ? 'system' : 'ops',
    type: 'user.erased',
    subjectType: 'user',
    subjectId: expertId,
    expertId,
    payload: { keptSignedContracts: keepSigned && heldFileIds.length > 0 },
  });

  return {
    storageKeys: erasedFiles
      .filter((file) => file.purgedAt === null)
      .map((file) => file.storageKey),
    identityChecks,
  };
}
