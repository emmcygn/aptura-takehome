import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentClock,
  assessmentTimestampText,
  assessments,
  jobs,
  jobSteps,
  type ApplicationStatus,
  type ApplicationStepState,
  type AttemptStatus,
  type StepKind,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import type { ApplicationCv } from '../../contracts/cv.js';
import { AppError } from '../../core/errors/app-error.js';
import { readApplyProof } from '../../core/pipeline/apply-proof.js';
import { visibleState } from '../../core/pipeline/phases.js';
import { isOpenTestPhase, isTestStep, type TestStepState } from '../../core/steps.js';
import { expertProcedure } from '../../trpc.js';
import { quickApply, readQuickApplyStatus } from './quick-apply.js';
import {
  applicationInput,
  mineInput,
  quickApplyInput,
  startInput,
  stepLinkInput,
  submitInput,
} from './schemas.js';
import {
  canWithdraw,
  notFound,
  startApplication,
  submitApplication,
  withdrawApplication,
} from './submission.js';
import { isResultUpdating, planTestSteps } from './test-plan.js';

/** Who acts next, and on what. The app turns the code into words and a link. */
export type NextAction =
  | {
      owner: 'expert';
      code:
        | 'add_cv'
        | 'add_details'
        | 'submit'
        | 'take_test'
        | 'continue_test'
        | 'retry_test'
        | 'view_onboarding';
      stepId: string | null;
    }
  /** `retryAt` is an ISO time. */
  | { owner: 'expert'; code: 'wait_to_retry'; stepId: string; retryAt: string }
  /** `stepId` is the step that has to wait. `attemptId` is the attempt to finish first. */
  | { owner: 'expert'; code: 'finish_other_test'; stepId: string; attemptId: string }
  | { owner: 'system'; code: 'updating' | 'marking'; stepId: string }
  | { owner: 'ops'; code: 'more_tries' | 'account_on_hold'; stepId: string }
  | { owner: 'ops'; code: 'mark_test' | 'review' | 'send_offer' | 'assign'; stepId: string | null }
  | { owner: 'none'; code: 'staffed' | 'declined' | 'withdrawn'; stepId: null };

export interface ApplicationStepView {
  id: string;
  kind: StepKind;
  title: string | null;
  state: ApplicationStepState;
  carriedOver: boolean;
}

interface StepRow {
  id: string;
  applicationId: string;
  assessmentId: string | null;
  kind: StepKind;
  title: string | null;
  /** What it should be now. A test step can be newer than the saved one. */
  status: ApplicationStepState;
  carriedOver: boolean;
  savedStatus: ApplicationStepState;
}

interface AttemptRow {
  id: string;
  stepId: string | null;
  status: AttemptStatus;
  awaiting: 'expert' | 'system' | 'ops' | null;
}

type Proof = Awaited<ReturnType<typeof readApplyProof>>;

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** One read-only snapshot for one expert, and the database's time in it. */
interface Reader {
  tx: Tx;
  seams: Context['seams'];
  expertId: string;
  asOf: Date;
}

/** Who is marking this quiz. It may have been handed in for another application. */
async function readMarking(
  { tx, expertId }: Reader,
  { id: stepId, assessmentId }: StepRow,
): Promise<NextAction> {
  const [waiting] =
    assessmentId === null
      ? []
      : await tx
          .select({ awaiting: assessmentAttempts.awaiting })
          .from(assessmentAttempts)
          .where(
            and(
              eq(assessmentAttempts.expertId, expertId),
              eq(assessmentAttempts.assessmentId, assessmentId),
              eq(assessmentAttempts.status, 'submitted'),
            ),
          )
          .orderBy(desc(assessmentAttempts.attemptNumber))
          .limit(1);
  return waiting?.awaiting === 'ops'
    ? { owner: 'ops', code: 'mark_test', stepId }
    : { owner: 'system', code: 'marking', stepId };
}

/** What the expert would be told if they tried to start this test now. */
async function readStart(reader: Reader, step: StepRow): Promise<NextAction> {
  const { tx, seams, expertId, asOf } = reader;
  const stepId = step.id;
  const start = await seams.attemptProgress.getStartStatus(tx, {
    expertId,
    target: { kind: 'application_step', applicationStepId: stepId },
    asOf,
  });
  switch (start.status) {
    case 'ready':
      return {
        owner: 'expert',
        code: step.status === 'failed' ? 'retry_test' : 'take_test',
        stepId,
      };
    case 'resume':
      return { owner: 'expert', code: 'continue_test', stepId };
    case 'cooldown':
      return {
        owner: 'expert',
        code: 'wait_to_retry',
        stepId,
        retryAt: start.retryAt.toISOString(),
      };
    case 'ops_required':
      return {
        owner: 'ops',
        code: start.reason === 'no_attempts_left' ? 'more_tries' : 'review',
        stepId,
      };
    case 'other_attempt_open':
      return { owner: 'expert', code: 'finish_other_test', stepId, attemptId: start.attemptId };
    case 'blocked':
      break;
  }
  switch (start.reason) {
    case 'account_blocked':
      return { owner: 'ops', code: 'account_on_hold', stepId };
    case 'result_pending':
      return readMarking(reader, step);
    case 'result_updating':
      return { owner: 'system', code: 'updating', stepId };
    case 'step_locked':
      // The step should be open, but its job has not saved that yet. A start
      // is refused until then. Nothing else that is locked is updating.
      return step.status === 'available' && step.savedStatus === 'locked'
        ? { owner: 'system', code: 'updating', stepId }
        : { owner: 'ops', code: 'review', stepId };
    // Only ops can fix these, so don't say that they are updating.
    case 'already_passed':
    case 'step_done':
    case 'application_closed':
    case 'assessment_not_published':
    case 'not_found':
    case 'project_not_active':
    case 'consent_required':
    case 'requirement_changed':
      return { owner: 'ops', code: 'review', stepId };
  }
}

/** The next test to finish. A sitting that is open or waiting comes first. */
async function nextTest(
  reader: Reader,
  step: StepRow,
  attempt: AttemptRow | undefined,
  updating: NextAction | null,
): Promise<NextAction> {
  const stepId = step.id;
  if (attempt?.status === 'in_progress') {
    const { tx, seams, expertId, asOf } = reader;
    const access = await seams.assessmentAccess.assertCanContinue(tx, {
      expertId,
      attemptId: attempt.id,
      asOf,
    });
    if (access.ok) return { owner: 'expert', code: 'continue_test', stepId };
    // Their saved answers stay readable, but they cannot add to them.
    const code = access.reason === 'account_blocked' ? 'account_on_hold' : 'review';
    return { owner: 'ops', code, stepId };
  }
  if (attempt?.status === 'submitted') {
    return attempt.awaiting === 'ops'
      ? { owner: 'ops', code: 'mark_test', stepId }
      : { owner: 'system', code: 'marking', stepId };
  }
  return updating ?? readStart(reader, step);
}

async function nextAction(
  reader: Reader,
  status: ApplicationStatus,
  steps: readonly StepRow[],
  attempts: ReadonlyMap<string, AttemptRow>,
  proof: Proof,
  updatingStepId: string | null,
): Promise<NextAction> {
  switch (status) {
    case 'draft': {
      const code =
        proof.cvFileId === null ? 'add_cv' : proof.detailsComplete ? 'submit' : 'add_details';
      return { owner: 'expert', code, stepId: null };
    }
    case 'submitted':
    case 'in_assessment': {
      const open = steps.find(
        (step) =>
          step.kind === 'assessment' && step.status !== 'passed' && step.status !== 'waived',
      );
      const updating: NextAction | null =
        updatingStepId === null
          ? null
          : { owner: 'system', code: 'updating', stepId: updatingStepId };
      return open === undefined
        ? (updating ?? { owner: 'ops', code: 'review', stepId: null })
        : nextTest(reader, open, attempts.get(open.id), updating);
    }
    case 'passed':
      return { owner: 'ops', code: 'send_offer', stepId: null };
    case 'offered':
    case 'onboarding':
      return { owner: 'expert', code: 'view_onboarding', stepId: null };
    case 'ready':
      return { owner: 'ops', code: 'assign', stepId: null };
    case 'staffed':
    case 'declined':
    case 'withdrawn':
      return { owner: 'none', code: status, stepId: null };
  }
}

/** Saved steps can be older than the profile while the application is a draft. */
function showStep(status: ApplicationStatus, step: StepRow, proof: Proof): ApplicationStepView {
  const { id, kind, title } = step;
  if (status !== 'draft' || (kind !== 'cv' && kind !== 'details')) {
    const state = visibleState(status, kind, step.status);
    return { id, kind, title, state, carriedOver: step.carriedOver };
  }
  const ready = kind === 'cv' ? proof.cvFileId !== null : proof.detailsComplete;
  const locked = kind === 'details' && proof.cvFileId === null;
  return {
    id,
    kind,
    title,
    state: ready ? 'passed' : locked ? 'locked' : 'available',
    carriedOver: ready && step.status === 'passed' && step.carriedOver,
  };
}

/** The plan and the real start check must use the same time. */
export const exactTime = (asOf: Date) => asOf.toISOString().replace('Z', '000Z');

/** The open test steps as they should be now, and the first quiz whose result is updating. */
async function readPlan({ tx, expertId, asOf }: Reader, applicationId: string) {
  const plan = await planTestSteps(tx, { expertId, applicationId, clock: exactTime(asOf) });
  let updatingStepId: string | null = null;
  for (const test of plan) {
    if (updatingStepId === null && test.key.kind === 'assessment') {
      if (await isResultUpdating(tx, test)) updatingStepId = test.target.step.id;
    }
  }
  const planned: ReadonlyMap<string, TestStepState> = new Map(
    plan.map(({ target, state }) => [target.step.id, state]),
  );
  return { planned, updatingStepId };
}

/**
 * Steps and next actions for this expert's own applications, in one snapshot.
 * The start check has no batch form, so it runs at most once per application,
 * and only if the next thing is a test with no newer result or open attempt.
 *
 * Ops review uses the same `next` in its own snapshot, so both pages always
 * agree. It passes its `asOf`, so that all of its page uses one time.
 */
export async function readProgress(
  tx: Tx,
  seams: Context['seams'],
  expertId: string,
  rows: readonly { id: string; status: ApplicationStatus }[],
  asOf?: Date,
) {
  const ids = rows.map(({ id }) => id);
  const proof = await readApplyProof(tx, expertId);
  const savedSteps =
    ids.length === 0
      ? []
      : await tx
          .select({
            id: applicationSteps.id,
            applicationId: applicationSteps.applicationId,
            assessmentId: jobSteps.assessmentId,
            kind: jobSteps.kind,
            title: assessments.title,
            status: applicationSteps.status,
            carriedOver: applicationSteps.carriedOver,
          })
          .from(applicationSteps)
          .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
          .leftJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
          .where(inArray(applicationSteps.applicationId, ids))
          .orderBy(asc(applicationSteps.applicationId), asc(jobSteps.position));
  const attemptRows: AttemptRow[] =
    ids.length === 0
      ? []
      : await tx
          .selectDistinctOn([assessmentAttempts.applicationStepId], {
            id: assessmentAttempts.id,
            stepId: assessmentAttempts.applicationStepId,
            status: assessmentAttempts.status,
            awaiting: assessmentAttempts.awaiting,
          })
          .from(assessmentAttempts)
          .where(
            and(
              eq(assessmentAttempts.expertId, expertId),
              inArray(assessmentAttempts.applicationId, ids),
              ne(assessmentAttempts.status, 'voided'),
            ),
          )
          .orderBy(
            asc(assessmentAttempts.applicationStepId),
            desc(assessmentAttempts.attemptNumber),
          );
  const attempts = new Map(
    attemptRows.flatMap((attempt) =>
      attempt.stepId === null ? [] : [[attempt.stepId, attempt] as const],
    ),
  );
  const reader: Reader = { tx, seams, expertId, asOf: asOf ?? (await assessmentClock(tx)) };
  const progress = [];
  for (const { id, status } of rows) {
    const { planned, updatingStepId } = await readPlan(reader, id);
    const own: StepRow[] = savedSteps
      .filter(({ applicationId }) => applicationId === id)
      .map((step) => {
        const { status: current, carriedOver } = planned.get(step.id) ?? step;
        return { ...step, status: current, carriedOver, savedStatus: step.status };
      });
    const next = await nextAction(reader, status, own, attempts, proof, updatingStepId);
    const test = own.find((step) => step.id === next.stepId);
    progress.push({
      steps: own.map((step) => showStep(status, step, proof)),
      next,
      /** True only if `next` is about a test that can be opened here. */
      quizAvailable:
        test !== undefined && isTestStep(test.kind) && seams.stepRunners.has(test.kind),
    });
  }
  return progress;
}

/** Only these fields reach the expert. */
const summary = {
  id: applications.id,
  jobId: applications.jobId,
  jobTitle: jobs.title,
  status: applications.status,
  createdAt: applications.createdAt,
  submittedAt: applications.submittedAt,
};

const submittedCv = (cv: ApplicationCv | null): ApplicationCv['state'] => cv?.state ?? 'no_cv';

function readApplication(ctx: Pick<Context, 'db' | 'seams'>, expertId: string, id: string) {
  return ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        ...summary,
        decidedBy: applications.decidedBy,
        declineReason: applications.declineReason,
      })
      .from(applications)
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .where(and(eq(applications.id, id), eq(applications.expertId, expertId)));
    if (row === undefined) throw notFound();
    const { decidedBy, declineReason, ...shown } = row;
    const [progress] = await readProgress(tx, ctx.seams, expertId, [row]);
    if (progress === undefined) throw new Error('The application has no progress');
    return {
      ...shown,
      ...progress,
      // Set only when ops made the decision. Who made it is private.
      declineReason: row.status === 'declined' && decidedBy !== null ? declineReason : null,
      submittedCv:
        row.submittedAt === null ? null : submittedCv(await ctx.seams.cv.getApplicationCv(tx, id)),
      canWithdraw: canWithdraw(row.status),
    };
  }, snapshot);
}

const stepRefused = (reason: string, message: string) =>
  new AppError({ code: 'PRECONDITION_FAILED', reason, message });

const stepLocked = () => stepRefused('step_locked', 'Finish the steps before this one first.');

const resultPending = () =>
  stepRefused('result_pending', 'Your result for this test is not ready yet.');

/**
 * Asks the real start check, even if the plan says the test is open. It can
 * refuse a step that its job has not opened yet. The start page explains
 * everything else, such as tries and waiting times.
 */
async function checkNewStart(
  { tx, seams: { assessmentAccess }, expertId, asOf }: Reader,
  applicationStepId: string,
): Promise<void> {
  const access = await assessmentAccess.assertCanStart(tx, {
    expertId,
    target: { kind: 'application_step', applicationStepId },
    asOf,
  });
  if (access.ok) return;
  if (access.reason === 'account_blocked') {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'account_blocked',
      message: "You can't start a test until the Aptura team makes your account active again.",
    });
  }
  if (access.reason === 'step_locked') throw stepLocked();
  if (access.reason === 'result_pending') throw resultPending();
}

/** Checks that a test can be opened, then links to its start page. Writes nothing. */
async function readStepLink(
  ctx: Pick<Context, 'db' | 'seams'>,
  expertId: string,
  applicationStepId: string,
): Promise<{ url: string }> {
  const kind = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        kind: jobSteps.kind,
        state: applicationSteps.status,
        applicationId: applications.id,
        status: applications.status,
      })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(and(eq(applicationSteps.id, applicationStepId), eq(applications.expertId, expertId)));
    if (row === undefined || !isTestStep(row.kind)) throw notFound();
    const [open] = await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(
        and(
          eq(assessmentAttempts.expertId, expertId),
          eq(assessmentAttempts.applicationStepId, applicationStepId),
          eq(assessmentAttempts.status, 'in_progress'),
        ),
      )
      .limit(1);
    // The start page decides whether they can continue, and shows saved answers.
    if (open !== undefined) return row.kind;
    if (!isOpenTestPhase(row.status, row.kind)) {
      throw stepRefused('application_closed', 'This test is not open for your application.');
    }
    // Things can change after the page loads, so plan again for the link.
    const reader: Reader = { tx, seams: ctx.seams, expertId, asOf: await assessmentClock(tx) };
    const { planned } = await readPlan(reader, row.applicationId);
    switch (planned.get(applicationStepId)?.status ?? row.state) {
      case 'available':
      case 'failed':
        await checkNewStart(reader, applicationStepId);
        return row.kind;
      case 'locked':
        throw stepLocked();
      case 'in_progress':
        throw resultPending();
      case 'passed':
      case 'waived':
        throw stepRefused('step_done', 'You have already finished this step.');
    }
  }, snapshot);
  const runner = ctx.seams.stepRunners.get(kind);
  if (runner === undefined) {
    throw new AppError({
      code: 'SERVICE_UNAVAILABLE',
      reason: 'test_unavailable',
      message: 'This test is unavailable right now. Please try again later.',
    });
  }
  return runner.start({ applicationStepId, expertId });
}

/** Application procedures for experts. */
export const applyProcedures = {
  quickApplyStatus: expertProcedure
    .input(startInput)
    .query(({ ctx, input }) => readQuickApplyStatus(ctx, ctx.user.id, input.jobId)),

  quickApply: expertProcedure
    .input(quickApplyInput)
    .mutation(({ ctx, input }) => quickApply(ctx, ctx.user.id, input)),

  start: expertProcedure
    .input(startInput)
    .mutation(({ ctx, input }) => startApplication(ctx, ctx.user.id, input)),

  mine: expertProcedure.input(mineInput).query(({ ctx, input: { cursor, limit } }) =>
    ctx.db.transaction(async (tx) => {
      const rows = await tx
        .select({
          ...summary,
          cursorAt: assessmentTimestampText<string>(applications.createdAt),
        })
        .from(applications)
        .innerJoin(jobs, eq(jobs.id, applications.jobId))
        .where(
          and(
            eq(applications.expertId, ctx.user.id),
            cursor === undefined
              ? undefined
              : sql`(${applications.createdAt}, ${applications.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`,
          ),
        )
        .orderBy(desc(applications.createdAt), desc(applications.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const progress = await readProgress(tx, ctx.seams, ctx.user.id, page);
      const last = page.at(-1);
      return {
        applications: page.flatMap(({ cursorAt: _cursorAt, ...shown }, index) => {
          const found = progress[index];
          return found === undefined ? [] : [{ ...shown, ...found }];
        }),
        nextCursor:
          rows.length > limit && last !== undefined
            ? { createdAt: last.cursorAt, id: last.id }
            : null,
      };
    }, snapshot),
  ),

  get: expertProcedure
    .input(applicationInput)
    .query(({ ctx, input }) => readApplication(ctx, ctx.user.id, input.applicationId)),

  submit: expertProcedure
    .input(submitInput)
    .mutation(({ ctx, input }) => submitApplication(ctx, ctx.user.id, input)),

  stepLink: expertProcedure
    .input(stepLinkInput)
    .query(({ ctx, input }) => readStepLink(ctx, ctx.user.id, input.applicationStepId)),

  withdraw: expertProcedure
    .input(applicationInput)
    .mutation(({ ctx, input }) => withdrawApplication(ctx, ctx.user.id, input)),
};
