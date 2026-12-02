import {
  agreementAddenda,
  applications,
  applicationSteps,
  assessmentAttemptActions,
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentDecisions,
  assessmentStartReceipts,
  contracts,
  credentialReviews,
  cvParses,
  events,
  expertCvAttachments,
  expertProfiles,
  expertStepResults,
  fakeOperations,
  fakeProviderStates,
  files,
  identityVerifications,
  integritySignals,
  jobs,
  notes,
  notifications,
  offers,
  outboxMessages,
  profileFields,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  providerOperations,
  resultChangeNotices,
  uploadObjects,
  users,
  type Tx,
} from '@aptura/db';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';

/*
 * The only module that writes for the demo reset (`pnpm demo:reset`). Every
 * write is a named function here, so the boundaries test lists each one.
 *
 * Many of these rows are history the app never deletes. Database triggers
 * refuse it. `liftGuards` turns off only the triggers below, inside the
 * reset's one transaction, and `restoreGuards` turns each one back on in its
 * saved mode before the commit. Other sessions never see them off: ALTER TABLE
 * holds an exclusive lock until the transaction ends. Local and demo databases
 * only; the caller checks that first.
 */

/** Delete or update guards that block moving an application back. */
const GUARDS = [
  ['events', 'events_append_only'],
  ['applications', 'applications_capture_cv'],
  ['assessment_attempts', 'assessment_attempts_keep_history'],
  ['assessment_decisions', 'assessment_decisions_keep_history'],
  ['assessment_start_receipts', 'assessment_start_receipts_keep_history'],
  ['assessment_attempt_actions', 'assessment_attempt_actions_keep_history'],
  ['assessment_attempt_delivery', 'assessment_attempt_delivery_no_delete'],
  ['expert_cv_attachments', 'expert_cv_attachments_guard'],
  ['upload_objects', 'upload_objects_guard'],
  ['files', 'files_preserve_tombstone'],
  ['files', 'files_guard_held_pdf_delete'],
  ['contracts', 'contracts_keep_signed'],
  ['offers', 'offers_freeze_sent_terms'],
  ['project_consents', 'project_consents_freeze_terms'],
  ['agreement_addenda', 'agreement_addenda_no_delete'],
  ['project_assignment_terms', 'project_assignment_terms_no_delete'],
] as const;

const MODES: Record<string, string> = {
  O: 'ENABLE TRIGGER',
  A: 'ENABLE ALWAYS TRIGGER',
  R: 'ENABLE REPLICA TRIGGER',
  D: 'DISABLE TRIGGER',
};

export type SavedGuards = { table: string; trigger: string; mode: string }[];

/** What the reset did, for the printed plan. */
export class ResetLog {
  readonly lines: string[] = [];
  readonly notes: string[] = [];
  private readonly counts = new Map<string, number>();

  count(what: string, n: number): void {
    if (n > 0) this.counts.set(what, (this.counts.get(what) ?? 0) + n);
  }
  line(text: string): void {
    this.flush();
    this.lines.push(text);
  }
  note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
  }
  /** Adds the counts since the last line under it. */
  flush(): void {
    for (const [what, n] of [...this.counts].sort(([a], [b]) => a.localeCompare(b))) {
      this.lines.push(`    ${what}: ${n}`);
    }
    this.counts.clear();
  }
}

export interface Writer {
  readonly tx: Tx;
  readonly log: ResetLog;
}

const safeName = (name: string) => {
  if (!/^[a-z_]+$/.test(name)) throw new Error('Unexpected table or trigger name');
  return name;
};

export async function liftGuards(tx: Tx): Promise<SavedGuards> {
  await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
  const saved: SavedGuards = [];
  for (const [table, trigger] of GUARDS) {
    const [row] = await tx.execute<{ mode: string }>(sql`
      SELECT t.tgenabled AS mode FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = ${`public.${table}`}::regclass AND t.tgname = ${trigger}`);
    if (row === undefined) continue;
    saved.push({ table, trigger, mode: row.mode });
    await tx.execute(
      sql.raw(`ALTER TABLE public.${safeName(table)} DISABLE TRIGGER ${safeName(trigger)}`),
    );
  }
  return saved;
}

export async function restoreGuards(tx: Tx, saved: SavedGuards): Promise<void> {
  for (const { table, trigger, mode } of saved) {
    const action = MODES[mode];
    if (action === undefined) throw new Error('Unknown trigger mode');
    await tx.execute(
      sql.raw(`ALTER TABLE public.${safeName(table)} ${action} ${safeName(trigger)}`),
    );
  }
}

// ---- Events and queued work ------------------------------------------------

/**
 * Deletes events and what points at them. A sent email can't be unsent, so its
 * notification row stays, without the link to the deleted event.
 */
export async function deleteEvents(w: Writer, eventIds: readonly string[]): Promise<void> {
  if (eventIds.length === 0) return;
  const ids = [...eventIds];
  const kept = await w.tx
    .update(notifications)
    .set({ eventId: null })
    .where(
      and(
        inArray(notifications.eventId, ids),
        eq(notifications.channel, 'email'),
        isNotNull(notifications.sentAt),
      ),
    )
    .returning({ id: notifications.id });
  if (kept.length > 0) {
    w.log.count('sent email records kept (an email cannot be unsent)', kept.length);
    w.log.note(
      'Sent email records are kept, without their event. Anyone who got the email still has it.',
    );
  }
  const removed = await w.tx
    .delete(notifications)
    .where(inArray(notifications.eventId, ids))
    .returning({ id: notifications.id });
  w.log.count('notifications deleted', removed.length);
  const signals = await w.tx
    .delete(integritySignals)
    .where(inArray(integritySignals.sourceEventId, ids))
    .returning({ id: integritySignals.id });
  w.log.count('integrity signals deleted', signals.length);
  const deleted = await w.tx
    .delete(events)
    .where(inArray(events.id, ids))
    .returning({ id: events.id });
  w.log.count('events deleted', deleted.length);
}

/**
 * Unfinished queued jobs whose payload names a deleted row. A job already handed
 * to the queue can still arrive once; the worker finds nothing to do.
 */
export async function deleteQueuedJobs(w: Writer, rowIds: readonly string[]): Promise<void> {
  if (rowIds.length === 0) return;
  const ids = sql.join(
    rowIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const deleted = await w.tx
    .delete(outboxMessages)
    .where(
      and(
        isNull(outboxMessages.completedAt),
        sql`EXISTS (SELECT 1 FROM unnest(ARRAY[${ids}]::text[]) AS id(value)
          WHERE ${outboxMessages.payload}::text LIKE '%' || id.value || '%')`,
      ),
    )
    .returning({ sentAt: outboxMessages.sentAt });
  w.log.count('queued jobs deleted', deleted.length);
  const handed = deleted.filter((row) => row.sentAt !== null).length;
  if (handed > 0) {
    w.log.count('of those, already handed to the queue', handed);
    w.log.note(
      'Some deleted jobs were already on the queue. The worker will get them once and find nothing to do.',
    );
  }
}

// ---- Applications ------------------------------------------------------------

export async function updateApplication(
  w: Writer,
  applicationId: string,
  values: Partial<typeof applications.$inferInsert>,
): Promise<void> {
  await w.tx.update(applications).set(values).where(eq(applications.id, applicationId));
}

export async function updateStep(
  w: Writer,
  stepId: string,
  values: Partial<typeof applicationSteps.$inferInsert>,
): Promise<void> {
  await w.tx.update(applicationSteps).set(values).where(eq(applicationSteps.id, stepId));
  w.log.count('application steps reset', 1);
}

export async function deleteApplication(w: Writer, applicationId: string): Promise<void> {
  const steps = await w.tx
    .delete(applicationSteps)
    .where(eq(applicationSteps.applicationId, applicationId))
    .returning({ id: applicationSteps.id });
  w.log.count('application steps deleted', steps.length);
  await w.tx.delete(applications).where(eq(applications.id, applicationId));
  w.log.count('applications deleted', 1);
}

// ---- Quiz attempts -----------------------------------------------------------

export async function deleteAttempts(w: Writer, attemptIds: readonly string[]): Promise<void> {
  if (attemptIds.length === 0) return;
  const ids = [...attemptIds];
  await w.tx
    .update(applicationSteps)
    .set({ resultAttemptId: null })
    .where(inArray(applicationSteps.resultAttemptId, ids));
  await w.tx.delete(resultChangeNotices).where(inArray(resultChangeNotices.attemptId, ids));
  const results = await w.tx
    .delete(expertStepResults)
    .where(inArray(expertStepResults.sourceAttemptId, ids))
    .returning({ id: expertStepResults.id });
  w.log.count('quiz results deleted', results.length);
  const decisions = await w.tx
    .delete(assessmentDecisions)
    .where(inArray(assessmentDecisions.attemptId, ids))
    .returning({ id: assessmentDecisions.id });
  w.log.count('quiz marks deleted', decisions.length);
  await w.tx
    .delete(assessmentAttemptActions)
    .where(inArray(assessmentAttemptActions.attemptId, ids));
  await w.tx.delete(assessmentStartReceipts).where(inArray(assessmentStartReceipts.attemptId, ids));
  await w.tx
    .delete(assessmentAttemptDelivery)
    .where(inArray(assessmentAttemptDelivery.attemptId, ids));
  const deleted = await w.tx
    .delete(assessmentAttempts)
    .where(inArray(assessmentAttempts.id, ids))
    .returning({ id: assessmentAttempts.id });
  w.log.count('quiz attempts deleted', deleted.length);
}

// ---- Offers, agreements and assignments ----------------------------------------

export async function deleteOffers(w: Writer, offerIds: readonly string[]): Promise<void> {
  if (offerIds.length === 0) return;
  const deleted = await w.tx
    .delete(offers)
    .where(inArray(offers.id, [...offerIds]))
    .returning({ id: offers.id });
  w.log.count('offers deleted', deleted.length);
}

/** Back to sent and unanswered. The terms never changed. */
export async function reopenOffer(w: Writer, offerId: string): Promise<void> {
  await w.tx
    .update(offers)
    .set({ status: 'sent', respondedAt: null })
    .where(eq(offers.id, offerId));
  w.log.count('offers back to unanswered', 1);
}

export async function deleteAgreements(w: Writer, offerIds: readonly string[]): Promise<void> {
  if (offerIds.length === 0) return;
  const ids = [...offerIds];
  const addenda = await w.tx
    .delete(agreementAddenda)
    .where(inArray(agreementAddenda.offerId, ids))
    .returning({ id: agreementAddenda.id });
  w.log.count('accepted offer texts deleted', addenda.length);
  const consents = await w.tx
    .delete(projectConsents)
    .where(inArray(projectConsents.offerId, ids))
    .returning({ id: projectConsents.id });
  w.log.count('project consents deleted', consents.length);
}

/** A consent that an assignment used becomes usable again. */
export async function reopenConsents(w: Writer, consentIds: readonly string[]): Promise<void> {
  if (consentIds.length === 0) return;
  const reopened = await w.tx
    .update(projectConsents)
    .set({ status: 'active', endedAt: null })
    .where(and(inArray(projectConsents.id, [...consentIds]), eq(projectConsents.status, 'used')))
    .returning({ id: projectConsents.id });
  w.log.count('project consents back to active', reopened.length);
}

export async function deleteAssignments(
  w: Writer,
  assignmentIds: readonly string[],
): Promise<void> {
  if (assignmentIds.length === 0) return;
  const ids = [...assignmentIds];
  await w.tx
    .delete(projectAssignmentTerms)
    .where(inArray(projectAssignmentTerms.assignmentId, ids));
  const deleted = await w.tx
    .delete(projectAssignments)
    .where(inArray(projectAssignments.id, ids))
    .returning({ id: projectAssignments.id });
  w.log.count('project assignments deleted', deleted.length);
}

// ---- Identity checks, contracts and provider work ------------------------------

/** The practice providers' saved answers for these provider references. */
async function deleteFakeProviderRefs(w: Writer, refs: readonly string[]): Promise<void> {
  const list = refs.filter((ref) => ref.length > 0);
  if (list.length === 0) return;
  await w.tx.delete(fakeProviderStates).where(inArray(fakeProviderStates.ref, list));
  await w.tx.delete(fakeOperations).where(inArray(fakeOperations.ref, list));
}

export async function deleteProviderOperations(
  w: Writer,
  operationIds: readonly string[],
): Promise<void> {
  if (operationIds.length === 0) return;
  const deleted = await w.tx
    .delete(providerOperations)
    .where(inArray(providerOperations.id, [...operationIds]))
    .returning({ id: providerOperations.id });
  w.log.count('provider operations deleted', deleted.length);
}

export async function deleteIdentityChecks(w: Writer, checkIds: readonly string[]): Promise<void> {
  if (checkIds.length === 0) return;
  const ids = [...checkIds];
  const operations = await w.tx
    .delete(providerOperations)
    .where(inArray(providerOperations.identityVerificationId, ids))
    .returning({ id: providerOperations.id });
  w.log.count('provider operations deleted', operations.length);
  const deleted = await w.tx
    .delete(identityVerifications)
    .where(inArray(identityVerifications.id, ids))
    .returning({ ref: identityVerifications.providerReference });
  w.log.count('identity checks deleted', deleted.length);
  await deleteFakeProviderRefs(
    w,
    deleted.map((row) => row.ref),
  );
}

export async function deleteContracts(w: Writer, contractIds: readonly string[]): Promise<void> {
  if (contractIds.length === 0) return;
  const ids = [...contractIds];
  const operations = await w.tx
    .delete(providerOperations)
    .where(inArray(providerOperations.contractId, ids))
    .returning({ id: providerOperations.id });
  w.log.count('provider operations deleted', operations.length);
  const deleted = await w.tx
    .delete(contracts)
    .where(inArray(contracts.id, ids))
    .returning({ ref: contracts.esignReference, fileId: contracts.signedFileId });
  w.log.count('contracts deleted', deleted.length);
  await deleteFakeProviderRefs(
    w,
    deleted.flatMap((row) => (row.ref === null ? [] : [row.ref])),
  );
  const signed = deleted.flatMap((row) => (row.fileId === null ? [] : [row.fileId]));
  if (signed.length > 0) {
    w.log.count('signed PDF records deleted', signed.length);
    w.log.note('Signed PDF and CV bytes stay in storage. Only their database records are removed.');
  }
  await deleteFiles(w, signed);
}

// ---- Files, CVs and profile details ---------------------------------------------

export async function deleteFiles(w: Writer, fileIds: readonly string[]): Promise<void> {
  if (fileIds.length === 0) return;
  const ids = [...fileIds];
  await w.tx.delete(uploadObjects).where(inArray(uploadObjects.fileId, ids));
  await w.tx.delete(files).where(inArray(files.id, ids));
}

/** Removes the expert's CVs and what was read from them. Back to just after sign-up. */
export async function clearProfileCv(w: Writer, expertId: string): Promise<string[]> {
  await w.tx
    .update(expertProfiles)
    .set({ cvFileId: null, parsedCv: null, parsedCvAt: null })
    .where(eq(expertProfiles.userId, expertId));
  await w.tx.delete(expertCvAttachments).where(eq(expertCvAttachments.expertId, expertId));
  const parses = await w.tx
    .select({ id: cvParses.id })
    .from(cvParses)
    .where(eq(cvParses.expertId, expertId));
  const parseIds = parses.map((row) => row.id);
  if (parseIds.length > 0) {
    const fields = await w.tx
      .delete(profileFields)
      .where(inArray(profileFields.sourceParseId, parseIds))
      .returning({ field: profileFields.field });
    w.log.count('profile fields from CV suggestions deleted', fields.length);
    await w.tx.delete(credentialReviews).where(inArray(credentialReviews.parseId, parseIds));
    await w.tx.delete(cvParses).where(inArray(cvParses.id, parseIds));
    w.log.count('CV readings deleted', parseIds.length);
  }
  const cvs = await w.tx
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.ownerUserId, expertId), eq(files.kind, 'cv')));
  const fileIds = cvs.map((row) => row.id);
  w.log.count('CV file records deleted', fileIds.length);
  if (fileIds.length > 0) {
    w.log.note('Signed PDF and CV bytes stay in storage. Only their database records are removed.');
  }
  await deleteFiles(w, fileIds);
  return [...parseIds, ...fileIds];
}

export async function clearProfileDetails(w: Writer, expertId: string): Promise<void> {
  const [cleared] = await w.tx
    .update(expertProfiles)
    .set({
      legalName: null,
      phone: null,
      countryCode: null,
      timezone: null,
      linkedinUrl: null,
      hourlyRateMinor: null,
      rateCurrency: null,
      weeklyHoursAvailable: null,
      detailsCompletedAt: null,
    })
    .where(and(eq(expertProfiles.userId, expertId), isNotNull(expertProfiles.detailsCompletedAt)))
    .returning({ id: expertProfiles.userId });
  if (cleared !== undefined) w.log.count('profile details cleared', 1);
}

// ---- Data made after the seed (--include-new) -------------------------------------

/** An expert account made after the seed, once nothing else refers to it. */
export async function deleteExpertAccount(w: Writer, expertId: string): Promise<void> {
  await w.tx.delete(users).where(and(eq(users.id, expertId), eq(users.role, 'expert')));
  w.log.count('expert accounts deleted', 1);
}

export async function deleteJob(w: Writer, jobId: string): Promise<void> {
  await w.tx.delete(jobs).where(eq(jobs.id, jobId));
  w.log.count('jobs deleted', 1);
}

/** Results, ops notes and integrity signals of an expert being deleted. */
export async function deleteExpertLeftovers(w: Writer, expertId: string): Promise<void> {
  await w.tx.delete(expertStepResults).where(eq(expertStepResults.expertId, expertId));
  await w.tx.delete(notes).where(eq(notes.expertId, expertId));
  await w.tx
    .delete(integritySignals)
    .where(
      or(eq(integritySignals.expertId, expertId), eq(integritySignals.relatedExpertId, expertId)),
    );
}

/** Every remaining provider operation of an expert being deleted. */
export async function deleteExpertOperations(w: Writer, expertId: string): Promise<void> {
  const deleted = await w.tx
    .delete(providerOperations)
    .where(
      or(eq(providerOperations.expertId, expertId), eq(providerOperations.reopenedBy, expertId)),
    )
    .returning({ id: providerOperations.id });
  w.log.count('provider operations deleted', deleted.length);
}
