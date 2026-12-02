import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessments,
  assessmentTimestampText,
  assessmentClock,
  jobs,
  jobSteps,
  readAssessmentResultCandidate,
  users,
  type Tx,
} from '@aptura/db';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import {
  chooseTestStepState,
  hasCurrentTestPrerequisites,
  isOpenTestPhase,
  readNewestStepAttempt,
  readTestSteps,
} from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import { openOwned } from './answers.js';
import * as api from './api-types.js';
import { canWork } from './lifecycle.js';
import { readCursor, writeCursor, type Position } from './my-cursor.js';
import { isQuizAttempt, notFound, readQuizAttempt, type QuizDeps, type QuizRow } from './rows.js';
import { attemptState, startPathOf, toProgress, toQuestions } from './views.js';

type TestStep = Awaited<ReturnType<typeof readTestSteps>>[number];

/**
 * Whether the saved step already shows what reconcile would choose now. Steps
 * that reconcile leaves alone, and older attempts, are never updating.
 */
async function isUpdating(tx: Tx, row: QuizRow, target: TestStep, asOf: Date): Promise<boolean> {
  const { expertId, assessmentId, id } = row.attempt;
  const { step, applicationStatus } = target;
  if (step.status === 'waived' || !isOpenTestPhase(applicationStatus, 'assessment')) return false;
  const newest = await readNewestStepAttempt(tx, step.id, assessmentId);
  if (target.assessmentId !== assessmentId || newest?.id !== id) return false;
  const clock = asOf.toISOString().replace('Z', '000Z');
  const key = { expertId, assessmentId, kind: 'assessment' as const };
  const expected = chooseTestStepState(
    newest,
    await readAssessmentResultCandidate(tx, key),
    clock,
    await hasCurrentTestPrerequisites(tx, target, expertId, clock),
  );
  return (
    step.status !== expected.status ||
    step.resultAttemptId !== expected.resultAttemptId ||
    step.resultBaselineId !== expected.resultBaselineId
  );
}

type Next = Pick<api.ResultView, 'next' | 'startPath' | 'retryAt'>;
const waitFor = (next: api.ResultView['next']): Next => ({ next, startPath: null, retryAt: null });

async function readNext(
  tx: Tx,
  deps: QuizDeps,
  row: QuizRow,
  target: TestStep,
  asOf: Date,
  { accessEnded, updating }: { accessEnded: boolean; updating: boolean },
): Promise<Next> {
  const { attempt, stepId } = row;
  const { expertId } = attempt;
  const state = attemptState(attempt, accessEnded);
  if (state === 'open') return waitFor('expert');
  if (state === 'access_ended') return waitFor('ops');
  if (state === 'waiting') return waitFor(attempt.awaiting === 'ops' ? 'ops' : 'system');
  if (state === 'passed') {
    if (updating) return waitFor('system');
    if (!isOpenTestPhase(target.applicationStatus, 'assessment')) return waitFor('nobody');
    const steps = await readTestSteps(tx, expertId, {
      applicationIds: [target.step.applicationId],
    });
    const unfinished = steps.some(
      ({ kind, step }) =>
        kind === 'assessment' && step.status !== 'passed' && step.status !== 'waived',
    );
    return waitFor(unfinished ? 'expert' : 'ops');
  }
  const status = await deps.seams.attemptProgress.getStartStatus(tx, {
    expertId,
    target: { kind: 'application_step', applicationStepId: stepId },
    asOf,
  });
  switch (status.status) {
    case 'ready':
    case 'resume':
    case 'other_attempt_open':
      return { next: 'expert', startPath: startPathOf(stepId), retryAt: null };
    case 'cooldown':
      return {
        next: 'expert',
        startPath: startPathOf(stepId),
        retryAt: status.retryAt.toISOString(),
      };
    case 'ops_required':
      return waitFor('ops');
    case 'blocked':
      if (status.reason === 'result_updating' || status.reason === 'result_pending') {
        return waitFor('system');
      }
      return waitFor(
        ['already_passed', 'application_closed', 'step_done'].includes(status.reason)
          ? 'nobody'
          : 'ops',
      );
  }
}

export function getResult(
  deps: QuizDeps,
  expertId: string,
  attemptId: string,
): Promise<api.ResultView> {
  return retryableTransaction(deps.db, async (tx) => {
    const { row, asOf, accessEnded } = await openOwned(tx, deps, expertId, attemptId);
    const [target] = await readTestSteps(tx, expertId, { stepId: row.stepId });
    if (target === undefined) throw notFound();
    const updating = await isUpdating(tx, row, target, asOf);
    const attempt = toProgress(row, asOf, accessEnded);
    const decided = attempt.state === 'passed' || attempt.state === 'not_passed';
    return api.resultView.parse({
      attempt,
      title: row.title,
      kind: row.kind,
      content: toQuestions(row),
      passed: decided ? attempt.state === 'passed' : null,
      marks:
        decided && row.attempt.finalScore !== null
          ? {
              percent: Math.round(Number(row.attempt.finalScore) * 10) / 10,
              passMark: Number(row.rules.passScore),
            }
          : null,
      // Nothing can write feedback on a quiz yet.
      feedback: null,
      application: { id: target.step.applicationId, state: updating ? 'updating' : 'current' },
      ...(await readNext(tx, deps, row, target, asOf, { accessEnded, updating })),
      heldForReview: row.holdResultsForReview,
    });
  });
}

const PAGE_SIZE = 50;

/** One page of a list. `next` is null on the last page. */
function page<Row>(rows: Row[]): { rows: Row[]; last: Row | null } {
  const shown = rows.slice(0, PAGE_SIZE);
  return { rows: shown, last: rows.length > PAGE_SIZE ? (shown.at(-1) ?? null) : null };
}

function readSteps(tx: Tx, expertId: string, after: string | undefined) {
  return tx
    .select({
      applicationStepId: applicationSteps.id,
      title: assessments.title,
      kind: assessments.kind,
      jobTitle: jobs.title,
      stepState: applicationSteps.status,
    })
    .from(applicationSteps)
    .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .innerJoin(assessments, eq(assessments.id, jobSteps.assessmentId))
    .where(
      and(
        eq(applications.expertId, expertId),
        eq(jobSteps.kind, 'assessment'),
        eq(assessments.kind, 'quiz'),
        // Finished applications only keep their results.
        or(
          inArray(applications.status, ['submitted', 'in_assessment']),
          inArray(applicationSteps.status, ['passed', 'failed']),
        ),
        after === undefined ? undefined : lt(applicationSteps.id, after),
      ),
    )
    .orderBy(desc(applicationSteps.id))
    .limit(PAGE_SIZE + 1);
}

function readAttempts(tx: Tx, expertId: string, after: Position['attempts'] | undefined) {
  return tx
    .select({
      id: assessmentAttempts.id,
      title: assessments.title,
      kind: assessments.kind,
      status: assessmentAttempts.status,
      passed: assessmentAttempts.passed,
      gradedAt: assessmentAttempts.gradedAt,
      startedAt: assessmentAttempts.startedAt,
      endedAt: assessmentAttempts.endedAt,
      exactStart: assessmentTimestampText<string>(assessmentAttempts.startedAt),
    })
    .from(assessmentAttempts)
    .innerJoin(users, eq(users.id, assessmentAttempts.expertId))
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .innerJoin(applicationSteps, eq(applicationSteps.id, assessmentAttempts.applicationStepId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        isQuizAttempt,
        after == null
          ? undefined
          : sql`(${assessmentAttempts.startedAt}, ${assessmentAttempts.id})
              < (${after.startedAt}::timestamptz, ${after.id}::uuid)`,
      ),
    )
    .orderBy(desc(assessmentAttempts.startedAt), desc(assessmentAttempts.id))
    .limit(PAGE_SIZE + 1);
}

/** A read-only list. It never closes an attempt, and a link here grants nothing. */
export function listMine(
  deps: QuizDeps,
  expertId: string,
  cursor: string | undefined,
): Promise<api.MyAssessments> {
  const from = cursor === undefined ? undefined : readCursor(deps.env, expertId, cursor);
  return deps.db.transaction(
    async (tx) => {
      const [owner] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.id, expertId),
            eq(users.role, 'expert'),
            eq(users.status, 'active'),
            isNull(users.anonymizedAt),
          ),
        );
      if (owner === undefined) throw notFound();
      const asOf = await assessmentClock(tx);
      // A null position means that list already ended.
      const steps = page(from?.steps === null ? [] : await readSteps(tx, expertId, from?.steps));
      const attempts = page(
        from?.attempts === null ? [] : await readAttempts(tx, expertId, from?.attempts),
      );

      const shown: api.MyAssessments['attempts'] = [];
      for (const attempt of attempts.rows) {
        const open =
          attempt.status === 'in_progress' ? await readQuizAttempt(tx, attempt.id, expertId) : null;
        const accessEnded =
          open !== null && !(await canWork(tx, deps.seams.assessmentAccess, open, asOf));
        shown.push({
          attemptId: attempt.id,
          title: attempt.title,
          kind: attempt.kind,
          state: attemptState(attempt, accessEnded),
          startedAt: attempt.startedAt.toISOString(),
          endedAt: attempt.endedAt?.toISOString() ?? null,
        });
      }
      const next: Position = {
        steps: steps.last?.applicationStepId ?? null,
        attempts:
          attempts.last === null
            ? null
            : { startedAt: attempts.last.exactStart, id: attempts.last.id },
      };
      return api.myAssessments.parse({
        nextCursor:
          next.steps === null && next.attempts === null
            ? null
            : writeCursor(deps.env, expertId, next),
        steps: steps.rows.map((step) => ({
          ...step,
          startPath: startPathOf(step.applicationStepId),
        })),
        attempts: shown,
      });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
