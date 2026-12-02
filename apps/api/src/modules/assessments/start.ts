import { createHash } from 'node:crypto';
import {
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentClock,
  assessmentResults,
  assessments,
  assessmentStartReceipts,
  assessmentVersions,
  newId,
  nextAssessmentAttemptNumber,
  readLatestAssessmentVersionQuota,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { AssessmentTarget, StartStatus } from '../../contracts/attempts.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import {
  lockAttemptExpert,
  lockTestStepParents,
  queueAttemptChange,
  readTestSteps,
} from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import * as api from './api-types.js';
import { emptyAnswers, readContent } from './content/quiz.js';
import { events } from './events.js';
import { limitWithExtraMs, lockExtraTime, readExtraTime } from './extra-time-view.js';
import { canWork, closeIfDue, queueCloseCheck } from './lifecycle.js';
import { matchesTarget, readOpenAttempts } from './progress.js';
import { limitWrites, notFound, readQuizAttempt, requestIdReused, type QuizDeps } from './rows.js';

type StepTarget = Extract<AssessmentTarget, { kind: 'application_step' }>;
type State = api.StartView['state'];
type Blocked = Extract<State, { status: 'blocked' }>['reason'];
type Open = Awaited<ReturnType<typeof readOpenAttempts>>;

/** A refused target shows nothing: no assessment, attempt or link. */
const refusedView = (reason: Blocked, asOf: Date): api.StartView =>
  api.startView.parse({
    state: { status: 'blocked', reason },
    serverNow: asOf.toISOString(),
    assessment: null,
    latestAttemptId: null,
    applicationId: null,
  });

type QuizTarget = {
  target: StepTarget;
  applicationId: string;
  assessmentId: string;
  title: string;
};

/** The quiz on this step of the expert's own application, or why it is refused. */
async function readQuizTarget(
  tx: Tx,
  expertId: string,
  target: AssessmentTarget,
): Promise<QuizTarget | { refused: Blocked }> {
  if (target.kind !== 'application_step') return { refused: 'consent_required' };
  const [step] = await readTestSteps(tx, expertId, { stepId: target.applicationStepId });
  if (step?.assessmentId == null) return { refused: 'not_found' };
  if (step.kind === 'project_test') return { refused: 'consent_required' };
  if (step.kind !== 'assessment') return { refused: 'not_found' };
  const [assessment] = await tx
    .select({ kind: assessments.kind, title: assessments.title })
    .from(assessments)
    .where(eq(assessments.id, step.assessmentId));
  if (assessment?.kind !== 'quiz') return { refused: 'version_not_available' };
  return {
    target,
    applicationId: step.step.applicationId,
    assessmentId: step.assessmentId,
    title: assessment.title,
  };
}

const assessmentChanged = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'assessment_changed',
    message: 'This quiz changed. Reload the page and try again.',
  });

/** Locks everything a Start can use, in the documented order, then reads the target again. */
async function lockStart(tx: Tx, expertId: string, requested: AssessmentTarget) {
  const owner = await lockAttemptExpert(tx, expertId);
  if (owner?.status !== 'active' || owner.anonymizedAt !== null) throw notFound();
  const found = await readQuizTarget(tx, expertId, requested);
  if ('refused' in found) return found;

  const open = await readOpenAttempts(tx, expertId);
  const stepIds = new Set([
    found.target.applicationStepId,
    ...open.flatMap(({ stepId }) => (stepId === null ? [] : [stepId])),
  ]);
  const steps = [];
  for (const stepId of stepIds) steps.push(...(await readTestSteps(tx, expertId, { stepId })));
  const quota = await readLatestAssessmentVersionQuota(tx, expertId, found.assessmentId);
  await lockTestStepParents(tx, expertId, steps, {
    assessmentIds: [
      found.assessmentId,
      ...open.map(({ assessmentId }) => assessmentId),
      ...steps.flatMap(({ assessmentId }) => (assessmentId === null ? [] : [assessmentId])),
    ],
    versionIds: [
      ...open.map(({ versionId }) => versionId),
      ...(quota === null ? [] : [quota.versionId]),
    ],
    projectIds: open.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])),
    stabilizeOrder: true,
  });
  if (open.length > 0) {
    const ids = open.map(({ id }) => id);
    await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(inArray(assessmentAttempts.id, ids))
      .orderBy(asc(assessmentAttempts.id))
      .for('no key update');
    await tx
      .select({ id: assessmentAttemptDelivery.attemptId })
      .from(assessmentAttemptDelivery)
      .where(inArray(assessmentAttemptDelivery.attemptId, ids))
      .orderBy(asc(assessmentAttemptDelivery.attemptId))
      .for('no key update');
  }
  await lockExtraTime(tx, expertId, found.assessmentId);

  const current = await readQuizTarget(tx, expertId, requested);
  if ('refused' in current) return current;
  if (current.assessmentId !== found.assessmentId) throw assessmentChanged();
  return { ...current, versionId: quota?.versionId ?? null };
}

/** These say nothing about the quiz itself, because the expert can't reach it. */
const HIDDEN = new Set<Blocked>([
  'not_found',
  'account_blocked',
  'application_closed',
  'step_locked',
  'project_not_active',
  'consent_required',
  'requirement_changed',
  'assessment_not_published',
  'version_not_available',
]);

/** Links only to a quiz attempt of this expert. Anything else needs ops. */
async function toState(
  tx: Tx,
  expertId: string,
  status: StartStatus,
  openId: string | undefined,
  latestAttemptId: string | null,
): Promise<State> {
  const link = async (id: string) => (await readQuizAttempt(tx, id, expertId)) !== null;
  switch (status.status) {
    case 'ready':
      return { status: 'ready' };
    case 'cooldown':
      return { status: 'cooldown', retryAt: status.retryAt.toISOString() };
    case 'blocked':
      return { status: 'blocked', reason: status.reason };
    case 'ops_required': {
      const id = status.reason === 'access_ended' ? (openId ?? null) : latestAttemptId;
      const attemptId = id !== null && (await link(id)) ? id : null;
      return { status: 'ops_required', reason: status.reason, attemptId };
    }
    case 'resume':
    case 'other_attempt_open':
      return (await link(status.attemptId))
        ? { status: status.status, attemptId: status.attemptId }
        : { status: 'ops_required', reason: 'access_ended', attemptId: null };
  }
}

/**
 * Whether this assessment has an open attempt of another kind, such as a
 * project test. This module must never end one, so Start can't replace it.
 */
async function hasOtherOpenKind(
  tx: Tx,
  expertId: string,
  assessmentId: string,
  open: Open,
): Promise<boolean> {
  for (const row of open.filter((attempt) => attempt.assessmentId === assessmentId)) {
    if ((await readQuizAttempt(tx, row.id, expertId)) === null) return true;
  }
  return false;
}

async function readVersion(tx: Tx, versionId: string) {
  const [row] = await tx
    .select({
      raw: assessmentVersions.content,
      rules: {
        passScore: assessmentVersions.passScore,
        maxAttempts: assessmentVersions.maxAttempts,
        retakeCooldownHours: assessmentVersions.retakeCooldownHours,
        timeLimitSeconds: assessmentVersions.timeLimitSeconds,
        resultValidDays: assessmentVersions.resultValidDays,
      },
    })
    .from(assessmentVersions)
    .where(eq(assessmentVersions.id, versionId));
  const content = row === undefined ? null : readContent('quiz', row.raw);
  return row === undefined || content === null ? null : { content, rules: row.rules };
}

async function buildView(
  tx: Tx,
  deps: QuizDeps,
  expertId: string,
  quiz: QuizTarget,
  asOf: Date,
): Promise<api.StartView> {
  const { target, assessmentId, applicationId, title } = quiz;
  const allOpen = await readOpenAttempts(tx, expertId);
  const open = allOpen.find((row) => matchesTarget(row, target));
  const [latest] = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.applicationStepId, target.applicationStepId),
        eq(assessmentAttempts.assessmentId, assessmentId),
        isNull(assessmentAttempts.projectId),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);
  const latestAttemptId = latest?.id ?? null;
  const status = await deps.seams.attemptProgress.getStartStatus(tx, { expertId, target, asOf });
  let state = await toState(tx, expertId, status, open?.id, latestAttemptId);
  if (state.status === 'ready' && (await hasOtherOpenKind(tx, expertId, assessmentId, allOpen))) {
    state = { status: 'ops_required', reason: 'access_ended', attemptId: null };
  }

  const resumed =
    state.status === 'resume' ? await readQuizAttempt(tx, state.attemptId, expertId) : null;
  if (resumed !== null && !(await canWork(tx, deps.seams.assessmentAccess, resumed, asOf))) {
    const [step] = await readTestSteps(tx, expertId, { stepId: target.applicationStepId });
    const reason = step?.step.status === 'waived' ? 'step_done' : 'step_locked';
    state = { status: 'blocked', reason };
  }

  const quota = await readLatestAssessmentVersionQuota(tx, expertId, assessmentId);
  const versionId =
    state.status === 'resume' ? resumed?.attempt.assessmentVersionId : quota?.versionId;
  const version = versionId === undefined ? null : await readVersion(tx, versionId);
  const usable =
    state.status === 'ready' || state.status === 'resume' || state.status === 'cooldown';
  if (version === null && usable) {
    state = { status: 'blocked', reason: 'version_not_available' };
  }

  const base = { serverNow: asOf.toISOString(), latestAttemptId, applicationId };
  const hidden = state.status === 'blocked' && HIDDEN.has(state.reason);
  if (version === null || hidden) {
    return api.startView.parse({ ...base, state, assessment: null });
  }
  const { content, rules } = version;
  const versionTitle = content.title ?? title;
  const extraTime = await readExtraTime(tx, expertId, assessmentId);
  let limitMs =
    rules.timeLimitSeconds === null
      ? null
      : limitWithExtraMs(rules.timeLimitSeconds, extraTime.percent);
  if (state.status === 'resume' && resumed !== null) {
    const { startedAt, dueAt } = resumed.attempt;
    limitMs = dueAt === null ? null : dueAt.getTime() - startedAt.getTime();
  }
  const passes = await assessmentResults.getCurrent(tx, {
    expertIds: [expertId],
    assessmentIds: [assessmentId],
    asOf,
  });
  const pass = passes.find(({ kind, status }) => kind === 'assessment' && status === 'passed');
  return api.startView.parse({
    ...base,
    state,
    assessment: {
      id: assessmentId,
      title: versionTitle,
      kind: 'quiz',
      instructions: content.instructions,
      itemCount: content.items.length,
      rules,
      timeLimitWithExtraSeconds: limitMs === null ? null : Math.ceil(limitMs / 1000),
      attemptsLeft: quota?.remaining ?? null,
      extraTime,
      currentPass: pass === undefined ? null : { expiresAt: pass.expiresAt?.toISOString() ?? null },
    },
  });
}

/** The open attempt for this step, if it is a quiz the expert may still work on. */
async function readWorkable(
  tx: Tx,
  deps: QuizDeps,
  expertId: string,
  target: StepTarget,
  open: Open,
  asOf: Date,
) {
  const same = open.find((row) => matchesTarget(row, target));
  if (same === undefined) return { same: false as const, row: null };
  const row = await readQuizAttempt(tx, same.id, expertId);
  const allowed = row !== null && (await canWork(tx, deps.seams.assessmentAccess, row, asOf));
  return { same: true as const, row: allowed ? row : null };
}

export function getStart(
  deps: QuizDeps,
  expertId: string,
  requested: AssessmentTarget,
): Promise<api.StartView> {
  return retryableTransaction(deps.db, async (tx) => {
    const quiz = await lockStart(tx, expertId, requested);
    const asOf = await assessmentClock(tx);
    if ('refused' in quiz) return refusedView(quiz.refused, asOf);
    const open = await readOpenAttempts(tx, expertId);
    const { row } = await readWorkable(tx, deps, expertId, quiz.target, open, asOf);
    if (row !== null) await closeIfDue(tx, deps.seams.assessmentAccess, row, asOf);
    return buildView(tx, deps, expertId, quiz, asOf);
  });
}

/** Ends an open attempt that lost access, in the same transaction as the one replacing it. */
async function endUnreachable(tx: Tx, attemptId: string, asOf: Date): Promise<void> {
  await tx
    .update(assessmentAttempts)
    .set({ status: 'expired', awaiting: null, endReason: 'access_ended', endedAt: asOf })
    .where(eq(assessmentAttempts.id, attemptId));
  await queueAttemptChange(tx, attemptId);
}

export function startAttempt(
  deps: QuizDeps,
  expertId: string,
  input: { target: AssessmentTarget; requestId: string },
): Promise<api.StartResult> {
  return retryableTransaction(deps.db, async (tx) => {
    const { requestId } = input;
    const quiz = await lockStart(tx, expertId, input.target);
    const asOf = await assessmentClock(tx);
    if ('refused' in quiz) {
      return { attemptId: null, start: refusedView(quiz.refused, asOf) };
    }
    const { target, assessmentId } = quiz;
    const access = deps.seams.assessmentAccess;
    const reply = async (attemptId: string | null) =>
      api.startResult.parse({
        attemptId,
        start: await buildView(tx, deps, expertId, quiz, asOf),
      });

    const inputHash = createHash('sha256').update(JSON.stringify(target)).digest('hex');
    const [receipt] = await tx
      .select({
        attemptId: assessmentStartReceipts.attemptId,
        inputHash: assessmentStartReceipts.inputHash,
      })
      .from(assessmentStartReceipts)
      .where(
        and(
          eq(assessmentStartReceipts.expertId, expertId),
          eq(assessmentStartReceipts.requestId, requestId),
        ),
      );
    if (receipt !== undefined) {
      if (receipt.inputHash !== inputHash) throw requestIdReused();
      return reply(receipt.attemptId);
    }
    const saveReceipt = (attemptId: string) =>
      tx.insert(assessmentStartReceipts).values({ expertId, requestId, inputHash, attemptId });

    const open = await readOpenAttempts(tx, expertId);
    const existing = await readWorkable(tx, deps, expertId, target, open, asOf);
    if (existing.row !== null) {
      const { id } = existing.row.attempt;
      await limitWrites(tx, deps.env, 'start', expertId, target.applicationStepId);
      await closeIfDue(tx, access, existing.row, asOf);
      await saveReceipt(id);
      return reply(id);
    }
    if (existing.same) return reply(null);

    const status = await deps.seams.attemptProgress.getStartStatus(tx, { expertId, target, asOf });
    if (status.status !== 'ready') return reply(null);
    // Only the locked version may be used. A newer one needs the page to be read again.
    if (status.versionId !== quiz.versionId) throw assessmentChanged();
    const version = await readVersion(tx, status.versionId);
    if (version === null) return reply(null);
    const check = await access.assertCanStart(tx, { expertId, target, asOf });
    if (!check.ok || check.binding.assessmentId !== assessmentId) return reply(null);

    if (await hasOtherOpenKind(tx, expertId, assessmentId, open)) return reply(null);

    await limitWrites(tx, deps.env, 'start', expertId, target.applicationStepId);
    // Only one attempt can be open for each assessment, and none of these can be continued.
    for (const prior of open.filter((row) => row.assessmentId === assessmentId)) {
      await endUnreachable(tx, prior.id, asOf);
    }
    const { timeLimitSeconds } = version.rules;
    const { percent } = await readExtraTime(tx, expertId, assessmentId);
    const attemptId = newId();
    await tx.insert(assessmentAttempts).values({
      id: attemptId,
      expertId,
      assessmentId,
      assessmentVersionId: status.versionId,
      applicationStepId: check.binding.applicationStepId,
      applicationId: check.binding.applicationId,
      attemptNumber: await nextAssessmentAttemptNumber(tx, expertId, assessmentId),
      startedAt: asOf,
      dueAt:
        timeLimitSeconds === null
          ? null
          : new Date(asOf.getTime() + limitWithExtraMs(timeLimitSeconds, percent)),
      awaiting: 'expert',
      responses: emptyAnswers,
    });
    await tx
      .insert(assessmentAttemptDelivery)
      .values({ attemptId, expertId, originalTimeLimitSeconds: timeLimitSeconds });
    await saveReceipt(attemptId);
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      type: 'assessment_attempt.started',
      subjectType: 'assessment_attempt',
      subjectId: attemptId,
      expertId,
      payload: { assessmentId, assessmentKind: 'quiz' },
    });
    await queueAttemptChange(tx, attemptId);
    if (timeLimitSeconds !== null) await queueCloseCheck(tx, attemptId);
    return reply(attemptId);
  });
}
