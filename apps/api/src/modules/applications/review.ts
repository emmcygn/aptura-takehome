import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessmentClock,
  assessments,
  assessmentTimestampText,
  events as eventRows,
  expertProfiles,
  getApplicationCv,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  resultChangeNotices,
  users,
  type ApplicationStatus,
  type Db,
  type Tx,
} from '@aptura/db';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { cappedCount, clampLimit, containsPattern } from '../../core/paging.js';
import { readDecisionClock } from '../../core/pipeline/consent.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { currentDecision } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import { changeStatus, lockApplications, staleState } from './advance.js';
import { exactTime, readProgress, type NextAction as ExpertAction } from './apply-procedures.js';
import { events } from './events.js';
import { refreshApplicationTests } from './reconcile.js';
import { isResultUpdating, planTestSteps } from './test-plan.js';

const WRITE_LIMIT: RateLimit = { name: 'applications.review', limit: 120, windowSeconds: 15 * 60 };
const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This application is unavailable.',
  });

const reasons = {
  steps_unfinished: "The expert hasn't finished the required steps.",
  result_updating: 'The result is updating. Try again in a moment.',
  expert_erased: 'This expert’s personal data has been erased.',
  stale_state: 'This has changed. Reload the page and try again.',
};
type Refusal = keyof typeof reasons;
function refuse(reason: Refusal): never {
  if (reason === 'stale_state') throw staleState();
  throw new AppError({ code: 'PRECONDITION_FAILED', reason, message: reasons[reason] });
}

const inReview = (status: ApplicationStatus): status is 'submitted' | 'in_assessment' =>
  status === 'submitted' || status === 'in_assessment';

function reviewSteps(tx: Tx, applicationId: string) {
  return tx
    .select({
      id: applicationSteps.id,
      kind: jobSteps.kind,
      title: assessments.title,
      assessmentKind: assessments.kind,
      status: applicationSteps.status,
      score: applicationSteps.score,
      resultAttemptId: applicationSteps.resultAttemptId,
      resultBaselineId: applicationSteps.resultBaselineId,
    })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(eq(applicationSteps.applicationId, applicationId))
    .orderBy(asc(jobSteps.position));
}

type ReviewStep = Awaited<ReturnType<typeof reviewSteps>>[number];

/**
 * What ops can decide on now. It uses the same plan as the expert's page and
 * the refresh, and writes nothing. `attempts` and `baselines` are the rows the
 * refresh can link to, and `missing` is every test without a current pass.
 *
 * A result is only updating when the shared saved result and the newest
 * decision differ. One that has only expired just needs a retake.
 *
 * `newerFails` lists steps that keep their own pass after a newer fail from
 * another application. The expert can't retake those, and ops can't count them.
 */
async function reviewGate(
  tx: Tx,
  application: { id: string; expertId: string },
  saved: readonly ReviewStep[],
  clock: string,
) {
  const plan = await planTestSteps(tx, {
    expertId: application.expertId,
    applicationId: application.id,
    clock,
  });
  const planned = new Map(plan.map(({ target, state }) => [target.step.id, state]));
  const steps = saved.map((step): ReviewStep => {
    const state = planned.get(step.id);
    if (state === undefined) return step;
    const { status, score, resultAttemptId, resultBaselineId } = state;
    return { ...step, status, score, resultAttemptId, resultBaselineId };
  });
  let updating = false;
  const missing = new Set<string>();
  const attempts = new Set<string>();
  const baselines = new Set<string>();
  const newerFails: string[] = [];
  for (const test of plan) {
    const { target, key, sitting, candidate, state } = test;
    if (key.kind !== 'assessment') continue;
    const testUpdating = await isResultUpdating(tx, test);
    updating ||= testUpdating;
    if (
      !testUpdating &&
      state.status === 'passed' &&
      sitting !== null &&
      state.resultAttemptId === sitting.id &&
      candidate?.status === 'failed' &&
      !(candidate.source.kind === 'attempt' && candidate.source.id === sitting.id)
    )
      newerFails.push(target.step.id);
    for (const { resultAttemptId, resultBaselineId } of [target.step, state]) {
      if (resultAttemptId !== null) attempts.add(resultAttemptId);
      if (resultBaselineId !== null) baselines.add(resultBaselineId);
    }
    // A step can keep its own pass after a newer fail on another application.
    const passed =
      candidate?.status === 'passed' &&
      currentDecision(candidate.decidedAt, candidate.expiresAt, clock);
    if (state.status !== 'passed' || !passed) missing.add(target.step.id);
  }
  return { plan, steps, updating, missing, attempts, baselines, newerFails };
}

type ReviewGate = Awaited<ReturnType<typeof reviewGate>>;

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/** The refresh must save every field exactly as planned, or nothing is saved. */
async function checkSavedPlan(tx: Tx, { plan }: ReviewGate): Promise<void> {
  if (plan.length === 0) return;
  const rows = await tx
    .select({
      id: applicationSteps.id,
      status: applicationSteps.status,
      score: applicationSteps.score,
      carriedOver: applicationSteps.carriedOver,
      resultAttemptId: applicationSteps.resultAttemptId,
      resultBaselineId: applicationSteps.resultBaselineId,
      startedAt: assessmentTimestampText<string | null>(applicationSteps.startedAt),
      submittedAt: assessmentTimestampText<string | null>(applicationSteps.submittedAt),
      completedAt: assessmentTimestampText<string | null>(applicationSteps.completedAt),
    })
    .from(applicationSteps)
    .where(
      inArray(
        applicationSteps.id,
        plan.map(({ target }) => target.step.id),
      ),
    );
  const saved = new Map(rows.map(({ id, ...state }) => [id, state]));
  for (const { target, state } of plan) {
    if (!isDeepStrictEqual(saved.get(target.step.id), state))
      throw new Error('A refreshed step does not match its plan');
  }
}

async function lockRefreshSources(tx: Tx, gate: ReviewGate) {
  if (gate.attempts.size > 0) {
    await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(inArray(assessmentAttempts.id, [...gate.attempts]))
      .orderBy(asc(assessmentAttempts.id))
      .for('key share');
  }
  if (gate.baselines.size > 0) {
    await tx
      .select({ id: assessmentResultBaselines.id })
      .from(assessmentResultBaselines)
      .where(inArray(assessmentResultBaselines.id, [...gate.baselines]))
      .orderBy(asc(assessmentResultBaselines.id))
      .for('key share');
  }
}

/** Why ops can't pass this application now, or null if they can. */
function passRefusal(
  status: ApplicationStatus,
  erased: boolean,
  steps: readonly ReviewStep[],
  gate: Pick<ReviewGate, 'updating' | 'missing'>,
): Refusal | null {
  if (erased) return 'expert_erased';
  if (!inReview(status)) return 'stale_state';
  if (gate.updating) return 'result_updating';
  const applied = (['cv', 'details'] as const).every((kind) => {
    const proof = steps.filter((step) => step.kind === kind);
    return proof.length > 0 && proof.every(({ status }) => status === 'passed');
  });
  return applied && gate.missing.size === 0 ? null : 'steps_unfinished';
}

/** Passes an application in review, with every result current at one exact time. */
export async function passApplication(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'>,
  actorId: string,
  applicationId: string,
) {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    // Every retry starts again from here.
    const [before] = await tx
      .select({ id: applications.id, expertId: applications.expertId, status: applications.status })
      .from(applications)
      .where(eq(applications.id, applicationId));
    if (before === undefined) throw notFound();
    await lockExpertsForPersonalData(tx, [before.expertId], [], [actorId]);
    const [actor] = await tx
      .select({
        role: users.role,
        status: users.status,
        anonymizedAt: users.anonymizedAt,
      })
      .from(users)
      .where(eq(users.id, actorId));
    if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
      throw new AppError({
        code: 'FORBIDDEN',
        reason: 'ops_inactive',
        message: 'Your account cannot review applications right now.',
      });
    }
    await lockApplications(tx, before.expertId, [before.id]);
    const [application] = await tx
      .select()
      .from(applications)
      .where(eq(applications.id, before.id));
    if (application?.expertId !== before.expertId || application.status !== before.status)
      throw staleState();
    const { id, expertId, status: from } = application;
    if (!inReview(from)) throw staleState();
    const saved = await reviewSteps(tx, id);
    // Only use the first time to choose which rows to lock. A result can expire
    // while this waits for them.
    const first = await reviewGate(tx, application, saved, await readDecisionClock(tx));
    await lockRefreshSources(tx, first);

    // Nothing waits after this. Use this one time for everything that follows.
    const clock = await readDecisionClock(tx);
    const gate = await reviewGate(tx, application, saved, clock);
    if (
      !sameIds(first.attempts, gate.attempts) ||
      !sameIds(first.baselines, gate.baselines) ||
      !sameIds(first.missing, gate.missing)
    )
      refuse('stale_state');
    const refusal = passRefusal(from, false, gate.steps, gate);
    if (refusal !== null) refuse(refusal);

    await refreshApplicationTests(tx, expertId, id, clock);
    await checkSavedPlan(tx, gate);
    await changeStatus(tx, application, 'passed', {
      decidedAt: sql<Date>`${clock}::timestamptz`,
      decidedBy: actorId,
    });
    await recordModuleEvent(tx, events, {
      type: 'application.passed',
      subjectType: 'application',
      subjectId: id,
      expertId,
      actor: { id: actorId, role: 'ops' },
      payload: { from, to: 'passed', waivedSteps: 0 },
    });
    checkRequestDeadline(ctx.deadline);
    return { applicationId: id, status: 'passed' as const };
  }).catch(rethrowDatabaseError);
}

const submissionPayload = z.object({ revision: z.int().positive() });
const cursorSchema = z.tuple([z.iso.datetime({ precision: 6 }), z.uuid()]);
function afterCursor(cursor: string | undefined) {
  if (cursor === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    // Invalid encodings are handled by the same validation as invalid values.
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'invalid_cursor',
      message: 'Reload the applicants list to continue.',
    });
  }
  const [clock, id] = parsed.data;
  const time = sql`${clock}::timestamptz`;
  return or(
    lt(applications.statusChangedAt, time),
    and(eq(applications.statusChangedAt, time), lt(applications.id, id)),
  );
}

function applicantRows(db: Db | Tx) {
  return db
    .select({
      applicationId: applications.id,
      status: applications.status,
      statusChangedAt: applications.statusChangedAt,
      exactTime: assessmentTimestampText<string>(applications.statusChangedAt),
      jobId: jobs.id,
      jobTitle: jobs.title,
      expertId: users.id,
      name: sql<
        string | null
      >`CASE WHEN ${users.anonymizedAt} IS NULL THEN coalesce(${expertProfiles.legalName}, ${users.fullName}) END`,
      erased: sql<boolean>`${users.anonymizedAt} IS NOT NULL`,
      pool: expertProfiles.poolStatus,
      accountStatus: users.status,
      submittedAt: applications.submittedAt,
      decidedAt: applications.decidedAt,
      decidedBy: applications.decidedBy,
      declineReason: applications.declineReason,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(users, eq(users.id, applications.expertId))
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id));
}

type Applicant = Awaited<ReturnType<typeof applicantRows>>[number];

/**
 * Who acts next while the application is in review, in ops' words. `next` is
 * the same one the expert sees, so the two pages cannot disagree.
 */
function reviewAction(next: ExpertAction, resultUpdating: boolean) {
  switch (next.code) {
    case 'take_test':
    case 'retry_test':
    case 'continue_test':
    case 'wait_to_retry':
    case 'finish_other_test':
      return { owner: 'expert', code: 'finish_test' } as const;
    case 'updating':
      // Either a result or a step that should be open is not saved yet.
      return {
        owner: 'system',
        code: resultUpdating ? 'result_updating' : 'step_updating',
      } as const;
    case 'marking':
      return { owner: 'system', code: 'mark_test' } as const;
    case 'mark_test':
      return { owner: 'ops', code: 'review_test' } as const;
    case 'account_on_hold':
      return { owner: 'ops', code: 'account_restricted' } as const;
    case 'more_tries':
      return { owner: 'ops', code: 'more_tries' } as const;
    case 'review':
      return { owner: 'ops', code: 'review' } as const;
    default:
      throw new Error('Unexpected next action for an application in review');
  }
}

type ReviewAction = ReturnType<typeof reviewAction>;

/**
 * Without `review`, an application in review has no confirmed next action,
 * because working it out takes several queries. The list shows that instead of
 * using saved steps, which can be out of date.
 */
function nextAction(row: Applicant, review?: ReviewAction) {
  if (row.erased) return { owner: 'none', code: 'expert_erased' } as const;
  switch (row.status) {
    case 'draft':
      return { owner: 'expert', code: 'submit' } as const;
    case 'submitted':
    case 'in_assessment':
      return review ?? ({ owner: 'unconfirmed', code: 'open_review' } as const);
    case 'passed':
      return { owner: 'ops', code: 'send_offer' } as const;
    case 'offered':
      return { owner: 'expert', code: 'respond_to_offer' } as const;
    case 'onboarding':
      return { owner: 'expert', code: 'complete_onboarding' } as const;
    case 'ready':
      return { owner: 'ops', code: 'assign' } as const;
    case 'staffed':
    case 'declined':
    case 'withdrawn':
      return { owner: 'none', code: row.status } as const;
  }
}

function applicantSummary(row: Applicant, review?: ReviewAction) {
  return {
    applicationId: row.applicationId,
    status: row.status,
    statusChangedAt: row.statusChangedAt,
    job: { id: row.jobId, title: row.jobTitle },
    expert: { id: row.expertId, name: row.name },
    nextAction: nextAction(row, review),
  };
}

export async function listApplicants(
  db: Db,
  input: {
    jobId?: string | undefined;
    status?: ApplicationStatus | undefined;
    cursor?: string | undefined;
    /** Expert name or job title. */
    search?: string | undefined;
    limit: number;
  },
) {
  const after = afterCursor(input.cursor);
  const limit = clampLimit(input.limit);
  const search = input.search?.trim();
  const matching = and(
    input.jobId === undefined ? undefined : eq(applications.jobId, input.jobId),
    input.status === undefined ? undefined : eq(applications.status, input.status),
    // A name only matches while it is shown (not erased), as the list shows it.
    search
      ? or(
          and(
            isNull(users.anonymizedAt),
            or(
              ilike(users.fullName, containsPattern(search)),
              ilike(expertProfiles.legalName, containsPattern(search)),
            ),
          ),
          ilike(jobs.title, containsPattern(search)),
        )
      : undefined,
  );
  return db
    .transaction(async (tx) => {
      const rows = await applicantRows(tx)
        .where(and(matching, after))
        .orderBy(desc(applications.statusChangedAt), desc(applications.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const jobOptions =
        input.cursor === undefined
          ? await tx
              .select({ id: jobs.id, title: jobs.title })
              .from(jobs)
              .where(
                sql`EXISTS (SELECT 1 FROM ${applications} WHERE ${applications.jobId} = ${jobs.id})`,
              )
              .orderBy(asc(jobs.title), asc(jobs.id))
          : [];
      return {
        items: page.map((row) => applicantSummary(row)),
        nextCursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(JSON.stringify([last.exactTime, last.applicationId])).toString(
                'base64url',
              )
            : null,
        jobs: jobOptions,
        total:
          input.cursor === undefined
            ? await cappedCount(
                tx,
                tx
                  .select({ one: sql`1` })
                  .from(applications)
                  .innerJoin(jobs, eq(jobs.id, applications.jobId))
                  .innerJoin(users, eq(users.id, applications.expertId))
                  .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
                  .where(matching),
              )
            : null,
      };
    }, snapshot)
    .catch(rethrowDatabaseError);
}

/** The plan and next action for an application in review, at one time. */
async function readReview(
  tx: Tx,
  seams: Context['seams'],
  row: Applicant,
  saved: readonly ReviewStep[],
) {
  const asOf = await assessmentClock(tx);
  const application = { id: row.applicationId, expertId: row.expertId };
  const gate = await reviewGate(tx, application, saved, exactTime(asOf));
  const [progress] = await readProgress(
    tx,
    seams,
    row.expertId,
    [{ id: row.applicationId, status: row.status }],
    asOf,
  );
  if (progress === undefined) throw new Error('The application has no progress');
  const action = reviewAction(progress.next, gate.updating);
  const unfinished = gate.plan.find(
    ({ key, state }) => key.kind === 'assessment' && state.status !== 'passed',
  );
  const sitting = unfinished?.sitting?.state;
  const pausedQuiz =
    row.accountStatus === 'active' &&
    row.pool === 'paused' &&
    saved.find(({ id }) => id === unfinished?.target.step.id)?.assessmentKind === 'quiz' &&
    sitting !== 'open' &&
    sitting !== 'waiting' &&
    !gate.updating;
  return { gate, steps: gate.steps, action, pausedQuiz };
}

/**
 * The details ops needs to review and make an offer, as they are now. Nothing
 * saves a copy when the expert applies, so later changes show here. Named
 * fields only: no email, phone or other profile data. Ops only sees them while
 * the application is submitted and still going, and never after erasure.
 */
async function readCurrentDetails(tx: Tx, row: Applicant) {
  const closed = row.status === 'declined' || row.status === 'withdrawn';
  if (row.erased || row.submittedAt === null || row.status === 'draft' || closed) return null;
  const [profile] = await tx
    .select({
      countryCode: expertProfiles.countryCode,
      timezone: expertProfiles.timezone,
      linkedinUrl: expertProfiles.linkedinUrl,
      weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
      hourlyRateMinor: expertProfiles.hourlyRateMinor,
      rateCurrency: expertProfiles.rateCurrency,
    })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, row.expertId));
  if (profile === undefined) return null;
  const { hourlyRateMinor, rateCurrency, ...details } = profile;
  return {
    ...details,
    hourlyRate:
      hourlyRateMinor === null || rateCurrency === null
        ? null
        : { minor: hourlyRateMinor, currency: rateCurrency },
  };
}

export async function readApplicationReview(
  { db, seams }: Pick<Context, 'db' | 'seams'>,
  applicationId: string,
) {
  return db
    .transaction(async (tx) => {
      const [row] = await applicantRows(tx).where(eq(applications.id, applicationId));
      if (row === undefined) throw notFound();
      const saved = await reviewSteps(tx, applicationId);
      const cv = await getApplicationCv(tx, applicationId);
      const review =
        inReview(row.status) && !row.erased ? await readReview(tx, seams, row, saved) : null;
      const gate: Pick<ReviewGate, 'updating' | 'missing' | 'newerFails'> = review?.gate ?? {
        updating: false,
        missing: new Set(),
        newerFails: [],
      };
      const steps = review?.steps ?? saved;
      const [submission] =
        row.submittedAt === null || row.erased
          ? []
          : await tx
              .select({ payload: eventRows.payload })
              .from(eventRows)
              .where(
                and(
                  eq(eventRows.type, 'application.submitted'),
                  eq(eventRows.subjectType, 'application'),
                  eq(eventRows.subjectId, applicationId),
                  eq(eventRows.expertId, row.expertId),
                ),
              )
              .orderBy(asc(eventRows.occurredAt), asc(eventRows.id))
              .limit(1);
      const accepted = submissionPayload.safeParse(submission?.payload);
      const notices = row.erased
        ? []
        : await tx
            .select({
              applicationStepId: resultChangeNotices.applicationStepId,
              revision: resultChangeNotices.revision,
              state: resultChangeNotices.state,
              score: resultChangeNotices.score,
              changedAt: resultChangeNotices.changedAt,
              acknowledgedAt: resultChangeNotices.acknowledgedAt,
            })
            .from(resultChangeNotices)
            .innerJoin(
              applicationSteps,
              eq(applicationSteps.id, resultChangeNotices.applicationStepId),
            )
            .where(
              and(
                eq(applicationSteps.applicationId, applicationId),
                isNull(resultChangeNotices.closedAt),
              ),
            )
            .orderBy(
              desc(resultChangeNotices.changedAt),
              asc(resultChangeNotices.applicationStepId),
            );
      return {
        ...applicantSummary(row, review?.action),
        details: await readCurrentDetails(tx, row),
        cv: cv?.state ?? 'no_cv',
        listingRevision: accepted.success ? accepted.data.revision : null,
        steps: steps.map(({ id, kind, title, status, score }) => ({
          id,
          kind,
          title,
          status,
          score: row.erased ? null : score,
        })),
        decision:
          row.decidedAt === null || row.erased
            ? null
            : {
                decidedAt: row.decidedAt,
                decidedBy: row.decidedBy,
                visibleReason: row.declineReason,
              },
        pausedQuiz: review?.pausedQuiz ?? false,
        newerFailStepIds: gate.newerFails,
        notices: row.status === 'withdrawn' ? [] : notices,
        actions: { pass: passRefusal(row.status, row.erased, steps, gate) },
      };
    }, snapshot)
    .catch(rethrowDatabaseError);
}
