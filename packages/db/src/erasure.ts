import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { appendEventRow } from './append-event.js';
import type { Tx } from './client.js';
import { eraseFakeProviderStates } from './erasure-fake-providers.js';
import { newId } from './ids.js';
import {
  applications,
  assessmentAttempts,
  contracts,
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
 * history, counts and foreign keys stay intact. Run it inside a transaction.
 *
 * `events` is not touched: it is append-only and holds ids only, which no
 * longer lead to a person once this has run. One `user.erased` event is added.
 *
 * Feature teams: if your tables hold personal data, erase it in the same
 * transaction, right after calling this.
 */
export async function eraseExpertPersonalData(
  tx: Tx,
  expertId: string,
  options: EraseExpertOptions,
): Promise<EraseExpertResult> {
  const keepSigned = options.keepSignedContracts ?? true;
  const now = new Date();

  const ids = options.actorUserId === null ? [expertId] : [expertId, options.actorUserId];
  const subjects = await tx
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(inArray(users.id, ids))
    .orderBy(users.id)
    .for('update');
  if (!subjects.some((user) => user.id === expertId && user.role === 'expert')) {
    throw new Error('No expert with the supplied id');
  }
  const actor = subjects.find((user) => user.id === options.actorUserId);
  if (options.actorUserId !== null && actor?.role !== 'ops') {
    throw new Error('Invalid erasure actor');
  }

  const [user] = await tx
    .update(users)
    .set({
      // No "+": normalize_email drops a +tag, which would give every erased
      // user the same email_normalized and flag them as duplicates of each other.
      email: `erased-${expertId}@erased.invalid`,
      fullName: 'Erased user',
      passwordHash: '!erased',
      status: 'deactivated',
      anonymizedAt: now,
    })
    .where(and(eq(users.id, expertId), eq(users.role, 'expert')))
    .returning({ id: users.id });
  if (!user) throw new Error('No expert with the supplied id');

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
    .where(
      and(eq(contracts.expertId, expertId), keepSigned ? isNull(contracts.signedAt) : undefined),
    );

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

  await tx
    .update(integritySignals)
    .set({ evidence: {}, resolutionNote: null })
    .where(
      or(eq(integritySignals.expertId, expertId), eq(integritySignals.relatedExpertId, expertId)),
    );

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

  const unfiledKeys = await eraseFakeProviderStates(tx, expertId);

  await tx.delete(sessions).where(eq(sessions.userId, expertId));
  await tx.delete(notifications).where(eq(notifications.recipientUserId, expertId));

  await appendEventRow(tx, {
    id: newId(),
    actorUserId: actor?.id ?? null,
    actorRole: actor?.role ?? 'system',
    type: 'user.erased',
    subjectType: 'user',
    subjectId: expertId,
    expertId,
    payload: { keptSignedContracts: keepSigned && heldFileIds.length > 0 },
  });

  return {
    storageKeys: [
      ...erasedFiles.filter((file) => file.purgedAt === null).map((file) => file.storageKey),
      ...unfiledKeys,
    ],
    identityChecks,
  };
}
