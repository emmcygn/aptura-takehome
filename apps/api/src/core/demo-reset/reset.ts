import {
  applications,
  applicationSteps,
  assessmentAttempts,
  contracts,
  events,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  lockUserRows,
  offers,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  providerOperations,
  users,
  type ApplicationStatus,
  type Db,
  type StepKind,
  type Tx,
} from '@aptura/db';
import { SEED_EMAILS } from '@aptura/db/seed';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { retryableTransaction } from '../transaction.js';
import {
  isOnboardingKind,
  isStage,
  isSubmitKind,
  isTestKind,
  stageIndex,
  stagesFor,
  statusFor,
  STAGES,
  type Position,
  type Stage,
} from './stages.js';
import * as write from './writes.js';
import { ResetLog, type Writer } from './writes.js';

export type ResetRequest =
  | {
      kind: 'one';
      email: string;
      /** A job ID or exact title. Needed when the expert has more than one application. */
      job?: string;
      back?: number;
      to?: Stage;
    }
  | { kind: 'all-demo'; includeNew: boolean };

export interface ResetResult {
  applied: boolean;
  lines: string[];
  notes: string[];
}

/** Thrown for a request that can't be carried out. The message is safe to print. */
export class ResetRefused extends Error {}

class DryRun extends Error {
  constructor(readonly result: ResetResult) {
    super('dry run');
  }
}

/**
 * Moves demo applications back. Everything runs in one READ COMMITTED
 * transaction. Without `apply`, the same work runs and is then rolled back, so
 * the printed plan is exactly what applying would do.
 */
export async function resetDemo(
  db: Db,
  request: ResetRequest,
  options: { apply: boolean },
): Promise<ResetResult> {
  try {
    return await retryableTransaction(db, async (tx) => {
      const log = new ResetLog();
      const saved = await write.liftGuards(tx);
      const w: Writer = { tx, log };
      if (request.kind === 'one') await resetOne(w, request);
      else await resetAllDemo(w, request.includeNew);
      await write.restoreGuards(tx, saved);
      log.flush();
      const result = { applied: options.apply, lines: log.lines, notes: log.notes };
      if (!options.apply) throw new DryRun(result);
      return result;
    });
  } catch (error) {
    if (error instanceof DryRun) return error.result;
    throw error;
  }
}

// ---- Reading one application ----------------------------------------------------

interface Step {
  id: string;
  kind: StepKind;
  position: number;
  status: string;
  carriedOver: boolean;
  score: number | null;
  startedAt: Date | null;
  submittedAt: Date | null;
  completedAt: Date | null;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  resultAttemptId: string | null;
  resultBaselineId: string | null;
  updatedAt: Date;
}

interface App {
  id: string;
  expertId: string;
  email: string;
  jobId: string;
  jobTitle: string;
  status: ApplicationStatus;
  decidedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  steps: Step[];
}

async function loadApp(tx: Tx, applicationId: string): Promise<App> {
  const [row] = await tx
    .select({
      id: applications.id,
      expertId: applications.expertId,
      email: users.email,
      jobId: applications.jobId,
      jobTitle: jobs.title,
      status: applications.status,
      decidedBy: applications.decidedBy,
      createdAt: applications.createdAt,
      updatedAt: applications.updatedAt,
    })
    .from(applications)
    .innerJoin(users, eq(users.id, applications.expertId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.id, applicationId));
  if (row === undefined) throw new ResetRefused('The application disappeared during the reset.');
  const steps = await tx
    .select({
      id: applicationSteps.id,
      kind: jobSteps.kind,
      position: jobSteps.position,
      status: applicationSteps.status,
      carriedOver: applicationSteps.carriedOver,
      score: applicationSteps.score,
      startedAt: applicationSteps.startedAt,
      submittedAt: applicationSteps.submittedAt,
      completedAt: applicationSteps.completedAt,
      reviewedBy: applicationSteps.reviewedBy,
      reviewedAt: applicationSteps.reviewedAt,
      resultAttemptId: applicationSteps.resultAttemptId,
      resultBaselineId: applicationSteps.resultBaselineId,
      updatedAt: applicationSteps.updatedAt,
    })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(eq(applicationSteps.applicationId, applicationId))
    .orderBy(asc(jobSteps.position));
  return { ...row, steps };
}

const kindsOf = (app: App) => app.steps.map((step) => step.kind);
const stepIds = (app: App, pick: (kind: StepKind) => boolean) =>
  app.steps.filter((step) => pick(step.kind)).map((step) => step.id);
const done = (step: Step) => step.status === 'passed' || step.status === 'waived';

async function attemptIdsOf(tx: Tx, applicationId: string, after?: Date): Promise<string[]> {
  const rows = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.applicationId, applicationId),
        after ? gt(assessmentAttempts.createdAt, after) : undefined,
      ),
    );
  return rows.map((row) => row.id);
}

/** Where the application is now. */
async function positionOf(tx: Tx, app: App): Promise<Position> {
  switch (app.status) {
    case 'draft':
    case 'declined':
    case 'withdrawn':
    case 'passed':
    case 'offered':
    case 'ready':
    case 'staffed':
      return app.status;
    case 'submitted':
    case 'in_assessment': {
      const tests = app.steps.filter((step) => isTestKind(step.kind));
      const started =
        tests.some((step) => step.status !== 'locked' && step.status !== 'available') ||
        (await attemptIdsOf(tx, app.id)).length > 0;
      return started && tests.length > 0 ? 'assessed' : 'in_assessment';
    }
    case 'onboarding': {
      const identity = app.steps.filter((step) => step.kind === 'identity');
      return identity.length > 0 && identity.every(done) ? 'identity' : 'onboarding';
    }
  }
}

// ---- Events --------------------------------------------------------------------

async function eventIds(tx: Tx, where: SQL | undefined, after?: Date): Promise<string[]> {
  if (where === undefined) return [];
  const rows = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(where, after ? gt(events.occurredAt, after) : undefined));
  return rows.map((row) => row.id);
}

const about = (ids: readonly string[]) =>
  ids.length === 0 ? undefined : inArray(events.subjectId, [...ids]);
const aboutTyped = (ids: readonly string[], types: readonly string[]) =>
  ids.length === 0
    ? undefined
    : and(inArray(events.subjectId, [...ids]), inArray(events.type, [...types]));
const anyOf = (...parts: (SQL | undefined)[]) => {
  const list = parts.filter((part): part is SQL => part !== undefined);
  return list.length === 0 ? undefined : or(...list);
};

// ---- Undoing one stage -----------------------------------------------------------

/**
 * One stage's undo. It removes what reaching that stage saved and changes rows
 * that stage changed back, then returns the IDs it removed. With `after`, it
 * only removes rows made after that time (the seed's), for --all-demo.
 */
type Undo = (w: Writer, app: App, after?: Date) => Promise<string[]>;

async function offerRows(tx: Tx, applicationId: string, after?: Date) {
  return tx
    .select({ id: offers.id, status: offers.status, respondedAt: offers.respondedAt })
    .from(offers)
    .where(
      and(eq(offers.applicationId, applicationId), after ? gt(offers.createdAt, after) : undefined),
    );
}

const undoStaffed: Undo = async (w, app, after) => {
  const { tx } = w;
  const assignments = (
    await tx
      .select({ id: projectAssignments.id })
      .from(projectAssignments)
      .where(
        and(
          eq(projectAssignments.applicationId, app.id),
          after ? gt(projectAssignments.createdAt, after) : undefined,
        ),
      )
  ).map((row) => row.id);
  const consents =
    assignments.length === 0
      ? []
      : (
          await tx
            .select({ id: projectAssignmentTerms.consentId })
            .from(projectAssignmentTerms)
            .where(inArray(projectAssignmentTerms.assignmentId, assignments))
        ).map((row) => row.id);
  const history = await eventIds(
    tx,
    anyOf(
      about(assignments),
      aboutTyped(consents, ['project_consent.used']),
      aboutTyped([app.id], ['application.staffed', 'application.unstaffed']),
    ),
    after,
  );
  await write.deleteEvents(w, history);
  await write.deleteAssignments(w, assignments);
  await write.reopenConsents(w, consents);
  if (assignments.length > 0) {
    w.log.note(
      "The project's staffing counter (project_staffing_state) is not moved back. It only orders writes, so a higher value is harmless.",
    );
  }
  return [...assignments, ...history];
};

const undoReady: Undo = async (w, app, after) => {
  const { tx } = w;
  const offerIds = (await offerRows(tx, app.id)).map((row) => row.id);
  const contractIds = (
    await tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(
        and(
          or(
            eq(contracts.applicationId, app.id),
            offerIds.length === 0 ? undefined : inArray(contracts.offerId, offerIds),
          ),
          after ? gt(contracts.createdAt, after) : undefined,
        ),
      )
  ).map((row) => row.id);
  const start = await onboardingStart(tx, app);
  // A contract operation can be saved before its contract.
  const reserved =
    start === null
      ? []
      : (
          await tx
            .select({ id: providerOperations.id })
            .from(providerOperations)
            .where(
              and(
                eq(providerOperations.expertId, app.expertId),
                eq(providerOperations.kind, 'contract'),
                isNull(providerOperations.contractId),
                gte(providerOperations.createdAt, start),
                after ? gt(providerOperations.createdAt, after) : undefined,
              ),
            )
        ).map((row) => row.id);
  const history = await eventIds(
    tx,
    anyOf(
      about(contractIds),
      about(stepIds(app, (kind) => kind === 'contract')),
      aboutTyped([app.id], ['application.onboarded']),
    ),
    after,
  );
  await write.deleteEvents(w, history);
  await write.deleteProviderOperations(w, reserved);
  await write.deleteContracts(w, contractIds);
  return [...contractIds, ...reserved, ...history];
};

/** When the expert accepted this application's offer. Onboarding rows are newer. */
async function onboardingStart(tx: Tx, app: App): Promise<Date | null> {
  const [row] = await tx
    .select({ at: offers.respondedAt })
    .from(offers)
    .where(and(eq(offers.applicationId, app.id), eq(offers.status, 'accepted')))
    .orderBy(desc(offers.respondedAt))
    .limit(1);
  return row?.at ?? null;
}

const undoIdentity: Undo = async (w, app, after) => {
  const { tx } = w;
  const start = await onboardingStart(tx, app);
  let checks: string[] = [];
  let operations: string[] = [];
  if (start !== null) {
    checks = (
      await tx
        .select({ id: identityVerifications.id })
        .from(identityVerifications)
        .where(
          and(
            eq(identityVerifications.expertId, app.expertId),
            gte(identityVerifications.createdAt, start),
            after ? gt(identityVerifications.createdAt, after) : undefined,
          ),
        )
    ).map((row) => row.id);
    operations = (
      await tx
        .select({ id: providerOperations.id })
        .from(providerOperations)
        .where(
          and(
            eq(providerOperations.expertId, app.expertId),
            eq(providerOperations.kind, 'identity'),
            isNull(providerOperations.identityVerificationId),
            gte(providerOperations.createdAt, start),
            after ? gt(providerOperations.createdAt, after) : undefined,
          ),
        )
    ).map((row) => row.id);
    if (checks.length > 0) {
      const others = await tx
        .select({ id: applications.id })
        .from(applications)
        .where(
          and(
            eq(applications.expertId, app.expertId),
            ne(applications.id, app.id),
            inArray(applications.status, ['onboarding', 'ready', 'staffed']),
          ),
        );
      if (others.length > 0) {
        w.log.note(
          `${app.email} has other applications in onboarding or later. An identity check belongs to the expert, so they lose it too.`,
        );
      }
    }
  }
  const history = await eventIds(
    tx,
    anyOf(about(checks), about(stepIds(app, (kind) => kind === 'identity'))),
    after,
  );
  await write.deleteEvents(w, history);
  await write.deleteProviderOperations(w, operations);
  await write.deleteIdentityChecks(w, checks);
  return [...checks, ...operations, ...history];
};

const undoOnboarding: Undo = async (w, app, after) => {
  const { tx } = w;
  const accepted = (await offerRows(tx, app.id)).filter((row) => row.status === 'accepted');
  const offerIds = accepted.map((row) => row.id);
  const consentIds =
    offerIds.length === 0
      ? []
      : (
          await tx
            .select({ id: projectConsents.id })
            .from(projectConsents)
            .where(inArray(projectConsents.offerId, offerIds))
        ).map((row) => row.id);
  const history = await eventIds(
    tx,
    anyOf(about(consentIds), aboutTyped(offerIds, ['offer.accepted'])),
    after,
  );
  await write.deleteEvents(w, history);
  await write.deleteAgreements(w, offerIds);
  for (const id of offerIds) await write.reopenOffer(w, id);
  return [...consentIds, ...history];
};

const undoOffered: Undo = async (w, app, after) => {
  const offerIds = (await offerRows(w.tx, app.id, after)).map((row) => row.id);
  const history = await eventIds(w.tx, about(offerIds), after);
  await write.deleteEvents(w, history);
  await write.deleteOffers(w, offerIds);
  return [...offerIds, ...history];
};

const undoPassed: Undo = async (w, app, after) => {
  const history = await eventIds(w.tx, aboutTyped([app.id], ['application.passed']), after);
  await write.deleteEvents(w, history);
  return history;
};

const undoAssessed: Undo = async (w, app, after) => {
  const { tx } = w;
  const attempts = await attemptIdsOf(tx, app.id, after);
  if (attempts.length > 0) {
    const elsewhere = await tx
      .select({ id: applicationSteps.id })
      .from(applicationSteps)
      .where(
        and(
          inArray(applicationSteps.resultAttemptId, attempts),
          ne(applicationSteps.applicationId, app.id),
        ),
      );
    if (elsewhere.length > 0) {
      throw new ResetRefused(
        `${app.email}'s quiz result on "${app.jobTitle}" is also used by another application. Move that one back first.`,
      );
    }
  }
  const history = await eventIds(
    tx,
    anyOf(about(attempts), about(stepIds(app, isTestKind))),
    after,
  );
  await write.deleteEvents(w, history);
  await write.deleteAttempts(w, attempts);
  return [...attempts, ...history];
};

const undoSubmitted: Undo = async (w, app, after) => {
  const history = await eventIds(
    w.tx,
    anyOf(
      aboutTyped([app.id], ['application.submitted', 'application.advanced']),
      about(stepIds(app, isSubmitKind)),
    ),
    after,
  );
  await write.deleteEvents(w, history);
  return history;
};

const PROFILE_EVENTS = [
  'expert.cv_attached',
  'expert.details_updated',
  'profile.parsed',
  'profile.shared_facts_changed',
];

const undoDraft: Undo = async (w, app, after) => {
  const { tx } = w;
  if (after !== undefined && app.createdAt <= after) {
    // A seeded application stays. Only events made after the seed go.
    const history = await eventIds(
      tx,
      anyOf(about([app.id]), about(app.steps.map((s) => s.id))),
      after,
    );
    await write.deleteEvents(w, history);
    return history;
  }
  const history = await eventIds(tx, anyOf(about([app.id]), about(app.steps.map((s) => s.id))));
  await write.deleteEvents(w, history);
  await write.deleteApplication(w, app.id);
  const removed = [app.id, ...app.steps.map((s) => s.id), ...history];
  const [other] = await tx
    .select({ id: applications.id })
    .from(applications)
    .where(eq(applications.expertId, app.expertId))
    .limit(1);
  if (other === undefined) removed.push(...(await clearProfile(w, app.expertId)));
  else {
    w.log.note(
      `${app.email} still has another application, so their CV and details stay. Move that one to start too to clear them.`,
    );
  }
  return removed;
};

/** CV and details go too: the expert is back to just after sign-up. */
async function clearProfile(w: Writer, expertId: string): Promise<string[]> {
  const cvRows = await w.tx
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.ownerUserId, expertId), eq(files.kind, 'cv')));
  const history = await eventIds(
    w.tx,
    anyOf(about(cvRows.map((row) => row.id)), aboutTyped([expertId], PROFILE_EVENTS)),
  );
  await write.deleteEvents(w, history);
  const removed = await write.clearProfileCv(w, expertId);
  await write.clearProfileDetails(w, expertId);
  // Parse events name the parse, not the expert.
  const parseHistory = await eventIds(w.tx, about(removed));
  await write.deleteEvents(w, parseHistory);
  return [...removed, ...history, ...parseHistory];
}

const UNDO: Record<Exclude<Stage, 'start'>, Undo> = {
  staffed: undoStaffed,
  ready: undoReady,
  identity: undoIdentity,
  onboarding: undoOnboarding,
  offered: undoOffered,
  passed: undoPassed,
  assessed: undoAssessed,
  in_assessment: undoSubmitted,
  draft: undoDraft,
};

/** Undoes a decline or a withdrawal and says where that leaves the application. */
async function undoExit(w: Writer, app: App, after?: Date): Promise<string[]> {
  const { tx } = w;
  if (app.status === 'declined') {
    const declined = (await offerRows(tx, app.id)).filter((row) => row.status === 'declined');
    const history = await eventIds(
      tx,
      anyOf(
        aboutTyped([app.id], ['application.declined']),
        aboutTyped(
          declined.map((row) => row.id),
          ['offer.declined'],
        ),
      ),
      after,
    );
    await write.deleteEvents(w, history);
    for (const offer of declined) await write.reopenOffer(w, offer.id);
    const status: ApplicationStatus = declined.length > 0 ? 'offered' : 'in_assessment';
    await write.updateApplication(w, app.id, { status, declineReason: null });
    return history;
  }
  const [last] = await tx
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(and(eq(events.subjectId, app.id), eq(events.type, 'application.withdrawn')))
    .orderBy(desc(events.occurredAt), desc(events.id))
    .limit(1);
  const from = (last?.payload as { from?: unknown } | undefined)?.from;
  const status: ApplicationStatus =
    typeof from === 'string' && from !== 'withdrawn' ? (from as ApplicationStatus) : 'draft';
  const history = await eventIds(tx, aboutTyped([app.id], ['application.withdrawn']), after);
  await write.deleteEvents(w, history);
  await write.updateApplication(w, app.id, { status, withdrawnAt: null });
  return history;
}

// ---- Making the application match its stage ----------------------------------------

/**
 * Sets the status, decision fields and step states that the target stage has.
 * Steps the target hasn't reached become locked and empty. The first step not
 * done becomes available, as the app leaves it. The app keeps identity and
 * contract locked until the offer is accepted. The seed opens the first one
 * as soon as the application passes, so --all-demo (`seedRule`) does too.
 */
async function normalize(
  w: Writer,
  app: App,
  target: Exclude<Stage, 'start'>,
  options: { exactStatus?: ApplicationStatus; seedRule?: boolean } = {},
): Promise<void> {
  const { exactStatus, seedRule = false } = options;
  const kinds = kindsOf(app);
  const at = stageIndex(target);
  // A CV or details step the app carried over when the draft was made stays.
  const keep = (step: Step) =>
    (isSubmitKind(step.kind) && (at >= stageIndex('in_assessment') || step.carriedOver)) ||
    (isTestKind(step.kind) && at >= stageIndex('assessed')) ||
    (step.kind === 'identity' && at >= stageIndex('identity')) ||
    (step.kind === 'contract' && at >= stageIndex('ready'));
  let opened = false;
  for (const step of app.steps) {
    if (keep(step) && (done(step) || !isOnboardingKind(step.kind))) {
      if (!done(step)) opened = true;
      continue;
    }
    // A phase's steps stay locked until the application reaches it.
    const waits =
      (isTestKind(step.kind) && at < stageIndex('in_assessment')) ||
      (isOnboardingKind(step.kind) && at < stageIndex(seedRule ? 'passed' : 'onboarding'));
    const status = opened || waits ? 'locked' : 'available';
    opened = true;
    const empty = {
      status,
      carriedOver: false,
      score: null,
      startedAt: null,
      submittedAt: null,
      completedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      resultAttemptId: null,
      resultBaselineId: null,
    } as const;
    const same = (Object.keys(empty) as (keyof typeof empty)[]).every(
      (key) => step[key] === empty[key],
    );
    if (!same) await write.updateStep(w, step.id, empty);
  }

  const values: Partial<typeof applications.$inferInsert> = {
    status: exactStatus ?? statusFor(target, kinds),
    declineReason: null,
    withdrawnAt: null,
  };
  if (target === 'draft') Object.assign(values, { submittedAt: null, cvFileId: null });
  if (at < stageIndex('passed')) Object.assign(values, { decidedAt: null, decidedBy: null });
  else if (app.decidedBy === null) {
    // An offer decline overwrites the pass decision. The pass event still has it.
    const [pass] = await w.tx
      .select({ at: events.occurredAt, by: events.actorUserId })
      .from(events)
      .where(and(eq(events.subjectId, app.id), eq(events.type, 'application.passed')))
      .orderBy(desc(events.occurredAt), desc(events.id))
      .limit(1);
    if (pass !== undefined) {
      Object.assign(values, { decidedAt: pass.at, decidedBy: pass.by });
      w.log.note(
        'An offer decline overwrote the pass time. It comes back from the pass event, up to a second off.',
      );
    }
  }
  await write.updateApplication(w, app.id, values);
}

/** Moves one application back to `target`, undoing every later stage. */
async function rewind(
  w: Writer,
  app: App,
  target: Stage,
  options: { after?: Date; exactStatus?: ApplicationStatus } = {},
): Promise<string[]> {
  const removed: string[] = [];
  let current = app;
  if (current.status === 'declined' || current.status === 'withdrawn') {
    removed.push(...(await undoExit(w, current, options.after)));
    current = await loadApp(w.tx, app.id);
  }
  for (const stage of [...STAGES].reverse()) {
    if (stage === 'start') continue;
    const later = stageIndex(stage) > stageIndex(target);
    // With --all-demo, the target stage's own rows made after the seed go too.
    const sweep = stage === target && options.after !== undefined;
    if (later || sweep) removed.push(...(await UNDO[stage](w, current, options.after)));
  }
  if (target !== 'start') {
    const exists = await w.tx
      .select({ id: applications.id })
      .from(applications)
      .where(eq(applications.id, app.id));
    if (exists.length > 0) {
      await normalize(w, await loadApp(w.tx, app.id), target, {
        ...(options.exactStatus === undefined ? {} : { exactStatus: options.exactStatus }),
        seedRule: options.after !== undefined,
      });
    }
  }
  return removed;
}

// ---- One expert ---------------------------------------------------------------------

async function findExpert(tx: Tx, email: string) {
  const [expert] = await tx
    .select({ id: users.id, email: users.email, role: users.role })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email.trim().toLowerCase()));
  if (expert === undefined) throw new ResetRefused(`No account uses ${email}.`);
  if (expert.role !== 'expert') throw new ResetRefused(`${email} is not an expert account.`);
  return expert;
}

async function findApplication(tx: Tx, expertId: string, email: string, job?: string) {
  const rows = await tx
    .select({ id: applications.id, jobId: jobs.id, title: jobs.title })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.expertId, expertId))
    .orderBy(asc(applications.createdAt));
  const matches =
    job === undefined
      ? rows
      : rows.filter((row) => row.jobId === job.toLowerCase() || row.title === job);
  if (matches.length === 1) return matches[0]?.id;
  if (matches.length === 0 && job !== undefined) {
    throw new ResetRefused(`${email} has no application for the job "${job}".`);
  }
  if (matches.length === 0) return undefined;
  const list = matches.map((row) => `  ${row.jobId}  ${row.title}`).join('\n');
  throw new ResetRefused(
    `${email} has ${matches.length} applications. Add --job with one of:\n${list}`,
  );
}

async function resetOne(w: Writer, request: Extract<ResetRequest, { kind: 'one' }>) {
  const { tx, log } = w;
  const expert = await findExpert(tx, request.email);
  await lockUserRows(tx, [expert.id], []);
  const applicationId = await findApplication(tx, expert.id, expert.email, request.job);
  if (applicationId === undefined) {
    if (request.to !== 'start') throw new ResetRefused(`${expert.email} has no application.`);
    log.line(`${expert.email}: no application. Clearing the CV and details if any.`);
    await write.deleteQueuedJobs(w, await clearProfile(w, expert.id));
    return;
  }
  const app = await loadApp(tx, applicationId);
  const from = await positionOf(tx, app);
  const ladder = stagesFor(kindsOf(app));
  let target: Stage;
  if (request.to !== undefined) {
    target = request.to;
    if (from !== 'declined' && from !== 'withdrawn' && stageIndex(target) >= stageIndex(from)) {
      if (target === from) {
        log.line(`${expert.email} / ${app.jobTitle}: already at ${from}. Nothing to do.`);
        return;
      }
      throw new ResetRefused(
        `${expert.email} is at ${from}, which is before ${target}. Reset only moves back.`,
      );
    }
  } else {
    let steps = request.back ?? 1;
    let at: Stage;
    if (from === 'declined' || from === 'withdrawn') {
      // Undoing the exit is the first step back.
      steps -= 1;
      at = await exitTarget(tx, app);
    } else at = from;
    const index = Math.max(0, ladder.indexOf(at) - steps);
    target = ladder[index] ?? 'start';
  }
  log.line(`${expert.email} / ${app.jobTitle}: ${from} -> ${target}`);
  const removed = await rewind(w, app, target);
  await write.deleteQueuedJobs(w, removed);
}

async function exitTarget(tx: Tx, app: App): Promise<Stage> {
  if (app.status === 'declined') {
    const declined = (await offerRows(tx, app.id)).some((row) => row.status === 'declined');
    if (declined) return 'offered';
    return (await attemptIdsOf(tx, app.id)).length > 0 ? 'assessed' : 'in_assessment';
  }
  const [last] = await tx
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.subjectId, app.id), eq(events.type, 'application.withdrawn')))
    .orderBy(desc(events.occurredAt), desc(events.id))
    .limit(1);
  const from = (last?.payload as { from?: unknown } | undefined)?.from;
  if (from === 'draft' || from === undefined) return 'draft';
  if (typeof from === 'string' && isStage(from)) return from;
  return (await attemptIdsOf(tx, app.id)).length > 0 ? 'assessed' : 'in_assessment';
}

// ---- Every seeded journey ----------------------------------------------------------------

/**
 * When the seed ran. The seed makes every row in one transaction, and the
 * profiles of its experts get that transaction's time. Every row the app saves
 * later is newer.
 */
export async function seedTime(tx: Tx): Promise<Date> {
  const [row] = await tx
    .select({
      at: sql<Date | null>`max(${expertProfiles.createdAt})`.mapWith((value) =>
        value === null ? null : new Date(value),
      ),
    })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(inArray(users.email, [...SEED_EMAILS.experts]));
  if (row?.at == null) {
    throw new ResetRefused('This database has no seeded experts. Run pnpm db:reset instead.');
  }
  return row.at;
}

/** Where the seed left the application, read from the seed's own events. */
async function seededPosition(
  tx: Tx,
  app: App,
  seededAt: Date,
): Promise<{ position: Position; status: ApplicationStatus } | null> {
  const offerIds = (await offerRows(tx, app.id)).map((row) => row.id);
  const history = await tx
    .select({ type: events.type, subjectId: events.subjectId, payload: events.payload })
    .from(events)
    .where(
      and(
        lte(events.occurredAt, seededAt),
        or(
          eq(events.subjectId, app.id),
          app.steps.length === 0
            ? undefined
            : inArray(
                events.subjectId,
                app.steps.map((s) => s.id),
              ),
          offerIds.length === 0 ? undefined : inArray(events.subjectId, offerIds),
        ),
      ),
    )
    .orderBy(asc(events.occurredAt), asc(events.id));
  let status: ApplicationStatus | null = null;
  let offered = false;
  let testStarted = false;
  let oneClick = false;
  const testSteps = new Set(stepIds(app, isTestKind));
  for (const event of history) {
    const to = (event.payload as { to?: unknown }).to;
    if (event.type === 'application.created') status = 'draft';
    else if (event.type === 'application.submitted') {
      status = 'submitted';
      oneClick = (event.payload as { oneClick?: unknown }).oneClick === true;
    } else if (
      [
        'application.passed',
        'application.declined',
        'application.withdrawn',
        'application.onboarded',
      ].includes(event.type) &&
      typeof to === 'string'
    ) {
      status = to as ApplicationStatus;
    } else if (event.type === 'offer.sent') offered = true;
    else if (event.type === 'step.started' && testSteps.has(event.subjectId)) testStarted = true;
  }
  if (status === null) return null;
  // The seed passes applications for jobs with no onboarding steps without a
  // pass event. Their tests have seeded, reviewed passes.
  const tests = app.steps.filter((step) => isTestKind(step.kind));
  if (status === 'submitted' && !testStarted && !oneClick && tests.length > 0) {
    const passes = await tx
      .select({ stepId: assessmentAttempts.applicationStepId })
      .from(assessmentAttempts)
      .where(
        and(
          eq(assessmentAttempts.applicationId, app.id),
          lte(assessmentAttempts.createdAt, seededAt),
          eq(assessmentAttempts.passed, true),
          isNotNull(assessmentAttempts.reviewedBy),
        ),
      );
    const passed = new Set(passes.map((row) => row.stepId));
    if (tests.every((step) => passed.has(step.id))) status = 'passed';
  }
  if (status === 'submitted' && testStarted) status = 'in_assessment';
  if (status === 'passed' && offered) status = 'offered';
  if (status === 'ready') {
    const live = await tx.execute<{ id: string }>(sql`
      SELECT a.id FROM project_assignments a
      WHERE a.application_id = ${app.id}
        AND EXISTS (SELECT 1 FROM events e WHERE e.subject_id = a.id
          AND e.type = 'project_assignment.created' AND e.occurred_at <= ${seededAt.toISOString()}::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.subject_id = a.id
          AND e.type = 'project_assignment.removed' AND e.occurred_at <= ${seededAt.toISOString()}::timestamptz)`);
    if (live.length > 0) status = 'staffed';
  }
  const position: Position =
    status === 'submitted'
      ? // A one-click application carried its passed tests over.
        oneClick && tests.length > 0
        ? 'assessed'
        : 'in_assessment'
      : status === 'in_assessment'
        ? 'assessed'
        : status === 'onboarding'
          ? 'onboarding'
          : status;
  return { position, status };
}

async function resetAllDemo(w: Writer, includeNew: boolean): Promise<void> {
  const { tx, log } = w;
  const seededAt = await seedTime(tx);
  const experts = await tx
    .select({ id: users.id, email: users.email, createdAt: expertProfiles.createdAt })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.role, 'expert'))
    .orderBy(asc(users.id));
  const newExperts = experts.filter((expert) => expert.createdAt > seededAt);
  await lockUserRows(
    tx,
    experts.map((expert) => expert.id),
    [],
  );
  const apps = await tx
    .select({ id: applications.id, createdAt: applications.createdAt })
    .from(applications)
    .orderBy(asc(applications.createdAt), asc(applications.id));
  const removed: string[] = [];
  let unchanged = 0;
  for (const row of apps) {
    if (row.createdAt > seededAt) continue;
    const app = await loadApp(tx, row.id);
    if (!(await changedAfter(tx, app, seededAt))) {
      unchanged += 1;
      continue;
    }
    const seeded = await seededPosition(tx, app, seededAt);
    const now = await positionOf(tx, app);
    if (seeded === null) {
      log.note(`${app.email} / ${app.jobTitle} has no seed history, so it was left alone.`);
      continue;
    }
    const exit = (p: Position) => p === 'declined' || p === 'withdrawn';
    if (exit(seeded.position)) {
      if (seeded.position !== now) {
        log.note(
          `${app.email} / ${app.jobTitle} was seeded as ${seeded.position} and is now ${now}. It can't be put back; run pnpm db:reset for that.`,
        );
      } else {
        log.note(
          `${app.email} / ${app.jobTitle} is ${now} as seeded, but changed since. Those changes stay.`,
        );
      }
      continue;
    }
    const target = seeded.position as Stage;
    const from = now;
    if (!exit(from) && stageIndex(from as Stage) < stageIndex(target)) {
      log.note(
        `${app.email} / ${app.jobTitle} is at ${from}, before its seeded stage ${target}. Reset can't move it forward; run pnpm db:reset for that.`,
      );
      continue;
    }
    log.line(`${app.email} / ${app.jobTitle}: ${from} -> ${target} (seeded)`);
    removed.push(
      ...(await rewind(w, app, target, { after: seededAt, exactStatus: seeded.status })),
    );
    await warnChangedSeedRows(w, app, seededAt);
  }
  log.line(`${unchanged} seeded applications were already as seeded.`);

  const newApps = apps.filter((row) => row.createdAt > seededAt);
  const newJobs = await tx
    .select({ id: jobs.id, title: jobs.title })
    .from(jobs)
    .where(gt(jobs.createdAt, seededAt));
  if (!includeNew) {
    if (newApps.length + newExperts.length + newJobs.length > 0) {
      log.line(
        `Left alone (pass --include-new to remove): ${newApps.length} new applications, ${newExperts.length} new experts, ${newJobs.length} new jobs.`,
      );
    }
    await write.deleteQueuedJobs(w, removed);
    return;
  }
  log.note(
    'New quizzes, projects, ops accounts and sign-in history stay. pnpm db:reset removes them.',
  );
  for (const row of newApps) {
    const app = await loadApp(tx, row.id);
    log.line(`${app.email} / ${app.jobTitle}: ${await positionOf(tx, app)} -> start (new)`);
    removed.push(...(await rewind(w, app, 'start')));
  }
  for (const expert of newExperts) {
    log.line(`${expert.email}: new expert account deleted`);
    removed.push(...(await deleteNewExpert(w, expert.id)));
  }
  const used = new Set(
    (await tx.select({ jobId: applications.jobId }).from(applications)).map((row) => row.jobId),
  );
  for (const job of newJobs) {
    if (used.has(job.id)) {
      log.note(`The new job "${job.title}" still has applications, so it stays.`);
      continue;
    }
    log.line(`New job "${job.title}" deleted`);
    const history = await eventIds(tx, about([job.id]));
    await write.deleteEvents(w, history);
    await write.deleteJob(w, job.id);
    removed.push(job.id, ...history);
  }
  await write.deleteQueuedJobs(w, removed);
}

/** Anything saved for this application after the seed. */
async function changedAfter(tx: Tx, app: App, seededAt: Date): Promise<boolean> {
  if (app.updatedAt > seededAt || app.steps.some((step) => step.updatedAt > seededAt)) return true;
  const ids = [app.id, ...app.steps.map((step) => step.id)];
  const offerIds = (await offerRows(tx, app.id)).map((row) => row.id);
  const attempts = await attemptIdsOf(tx, app.id);
  const recent = await eventIds(tx, about([...ids, ...offerIds, ...attempts]), seededAt);
  return recent.length > 0 || (await attemptIdsOf(tx, app.id, seededAt)).length > 0;
}

/** Seeded rows edited in place during the demo, which a reset can't restore. */
async function warnChangedSeedRows(w: Writer, app: App, seededAt: Date): Promise<void> {
  const edited = await w.tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.applicationId, app.id),
        lte(assessmentAttempts.createdAt, seededAt),
        gt(assessmentAttempts.updatedAt, seededAt),
      ),
    );
  if (edited.length > 0) {
    w.log.note(
      `${app.email} / ${app.jobTitle}: a seeded quiz attempt was changed during the demo and keeps those changes. pnpm db:reset restores it exactly.`,
    );
  }
}

/** A new expert's remaining rows, then the account. */
async function deleteNewExpert(w: Writer, expertId: string): Promise<string[]> {
  const { tx } = w;
  const removed = await clearProfile(w, expertId);
  const checks = (
    await tx
      .select({ id: identityVerifications.id })
      .from(identityVerifications)
      .where(eq(identityVerifications.expertId, expertId))
  ).map((row) => row.id);
  const contractIds = (
    await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.expertId, expertId))
  ).map((row) => row.id);
  const history = await eventIds(
    tx,
    anyOf(
      inArray(events.expertId, [expertId]),
      inArray(events.actorUserId, [expertId]),
      about([expertId, ...checks, ...contractIds]),
    ),
  );
  await write.deleteEvents(w, history);
  await write.deleteExpertOperations(w, expertId);
  await write.deleteIdentityChecks(w, checks);
  await write.deleteContracts(w, contractIds);
  // Practice quizzes and results that no application stage removed.
  const attempts = (
    await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.expertId, expertId))
  ).map((row) => row.id);
  await write.deleteAttempts(w, attempts);
  await write.deleteExpertLeftovers(w, expertId);
  const leftovers = await tx
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.ownerUserId, expertId), notInArray(files.kind, ['cv'])));
  await write.deleteFiles(
    w,
    leftovers.map((row) => row.id),
  );
  await write.deleteExpertAccount(w, expertId);
  return [...removed, ...checks, ...contractIds, ...history, expertId];
}
