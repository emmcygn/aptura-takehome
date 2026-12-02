import { demoAllowed } from '../../core/demo.js';
import {
  assessmentAttempts,
  assessmentAttemptCutoffSql,
  assessmentClock,
  assessmentTimestampText,
  assessmentVersions,
  assessments,
  getAttemptCutoff,
  newId,
  nextAssessmentAttemptNumber,
  readLatestAssessmentVersionQuota,
  users,
  type AssessmentAttempt,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Env } from '@aptura/config';
import {
  hasAttemptReachedCutoff,
  type AssessmentTarget,
  type StartStatus,
} from '../../contracts/attempts.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import {
  lockAttemptExpert,
  lockTestStepParents,
  queueAttemptChange,
  readTestSteps,
} from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { Seams } from '../../seams.js';
import { events } from './events.js';
import { matchesTarget, readOpenAttempts } from './progress.js';
import {
  gradePracticeQuiz,
  practiceAnswers,
  publicPracticeQuestions,
  readPracticeQuiz,
  validatePracticeAnswers,
  type PracticeAnswers,
} from './practice-quiz.js';

const answersSchema = z.strictObject({
  format: z.literal('practice_quiz_v1'),
  revision: z.int().nonnegative(),
  answers: practiceAnswers,
});
type SavedAnswers = z.infer<typeof answersSchema>;
const initialAnswers: SavedAnswers = { format: 'practice_quiz_v1', revision: 0, answers: {} };

type Deps = { db: Db; env: Env; seams: Pick<Seams, 'assessmentAccess' | 'attemptProgress'> };

async function quizVersion(tx: Tx, versionId: string) {
  const [version] = await tx
    .select({
      passScore: assessmentVersions.passScore,
      content: assessmentVersions.content,
      timeLimitSeconds: assessmentVersions.timeLimitSeconds,
    })
    .from(assessmentVersions)
    .innerJoin(assessments, eq(assessments.id, assessmentVersions.assessmentId))
    .where(
      and(
        eq(assessmentVersions.id, versionId),
        isNotNull(assessmentVersions.publishedAt),
        eq(assessments.kind, 'quiz'),
      ),
    );
  if (version === undefined) return null;
  const { content, timeLimitSeconds, passScore } = version;
  const quiz = readPracticeQuiz(content);
  return quiz === null ||
    passScore === null ||
    timeLimitSeconds === null ||
    timeLimitSeconds > 7 * 86_400
    ? null
    : { quiz, passScore, timeLimitSeconds };
}

function savedAnswers(responses: unknown, allowEmpty: boolean): SavedAnswers | null {
  const parsed = answersSchema.safeParse(responses);
  if (parsed.success) return parsed.data;
  return allowEmpty && z.strictObject({}).safeParse(responses).success ? initialAnswers : null;
}

type AttemptRow = { attempt: AssessmentAttempt; dueAt: string | null };

async function readAttempt(tx: Tx, expertId: string, attemptId: string) {
  const [row] = await tx
    .select({
      attempt: assessmentAttempts,
      dueAt: assessmentTimestampText<string | null>(assessmentAttempts.dueAt),
    })
    .from(assessmentAttempts)
    .where(and(eq(assessmentAttempts.expertId, expertId), eq(assessmentAttempts.id, attemptId)));
  return row;
}

function attemptView(row: AttemptRow, answers: SavedAnswers, asOf: Date, accessEnded = false) {
  const { attempt, dueAt } = row;
  const decided =
    (attempt.status === 'graded' || attempt.status === 'expired') && attempt.gradedAt !== null;
  const state = accessEnded
    ? 'access_ended'
    : attempt.status === 'in_progress'
      ? 'open'
      : decided && attempt.passed === true
        ? 'passed'
        : decided && attempt.passed === false
          ? 'failed'
          : attempt.status === 'submitted'
            ? 'waiting'
            : attempt.status === 'voided'
              ? 'voided'
              : 'ended';
  return {
    id: attempt.id,
    state,
    answers: answers.answers,
    revision: answers.revision,
    dueAt: attempt.dueAt?.toISOString() ?? null,
    cutoffAt: getAttemptCutoff(dueAt)?.toISOString() ?? null,
    serverTime: asOf.toISOString(),
    endReason: attempt.endReason,
  };
}

type PracticePage = {
  status: StartStatus;
  remaining: number | null;
  timeLimitSeconds: number | null;
  otherAttemptUrl: string | null;
  attempt:
    | (ReturnType<typeof attemptView> & { questions: ReturnType<typeof publicPracticeQuestions> })
    | null;
};

function blocked(reason: 'not_found' | 'assessment_not_published'): StartStatus {
  return { status: 'blocked', reason };
}

async function readPage(
  tx: Tx,
  deps: Deps,
  expertId: string,
  target: AssessmentTarget,
  asOf: Date,
): Promise<PracticePage> {
  const status = await deps.seams.attemptProgress.getStartStatus(tx, { expertId, target, asOf });
  const empty = {
    status,
    remaining: null,
    timeLimitSeconds: null,
    attempt: null,
    otherAttemptUrl: null,
  };
  if (target.kind !== 'application_step') return empty;
  const [step] = await readTestSteps(tx, expertId, { stepId: target.applicationStepId });
  if (step?.kind !== 'assessment' || step.assessmentId === null) return empty;

  const quota = await readLatestAssessmentVersionQuota(tx, expertId, step.assessmentId);
  const latestQuiz = quota === null ? null : await quizVersion(tx, quota.versionId);
  const summary: PracticePage = {
    ...empty,
    timeLimitSeconds: latestQuiz?.timeLimitSeconds ?? null,
    remaining: latestQuiz === null ? null : (quota?.remaining ?? null),
  };

  if (status.status === 'other_attempt_open') {
    const other = await readAttempt(tx, expertId, status.attemptId);
    if (other?.attempt.applicationStepId != null && other.attempt.projectId === null) {
      summary.otherAttemptUrl = `/assessments/start/step/${other.attempt.applicationStepId}`;
    }
  }

  const [latest] = await tx
    .select({
      attempt: assessmentAttempts,
      dueAt: assessmentTimestampText<string | null>(assessmentAttempts.dueAt),
    })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.applicationStepId, target.applicationStepId),
        eq(assessmentAttempts.assessmentId, step.assessmentId),
        isNull(assessmentAttempts.projectId),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);
  const row =
    status.status === 'resume' && latest?.attempt.id !== status.attemptId
      ? await readAttempt(tx, expertId, status.attemptId)
      : latest;
  if (row !== undefined) {
    const open = row.attempt.status === 'in_progress';
    const accessEnded =
      open && status.status === 'ops_required' && status.reason === 'access_ended';
    const saved = savedAnswers(row.attempt.responses, status.status === 'resume');
    const version = await quizVersion(tx, row.attempt.assessmentVersionId);
    if (
      saved !== null &&
      version !== null &&
      (!open || accessEnded || (status.status === 'resume' && row.dueAt !== null))
    ) {
      return {
        ...summary,
        timeLimitSeconds:
          open && !accessEnded ? version.timeLimitSeconds : summary.timeLimitSeconds,
        attempt: {
          ...attemptView(row, saved, asOf, accessEnded),
          questions: publicPracticeQuestions(version.quiz),
        },
      };
    }
  }

  if (status.status === 'resume' || (status.status === 'ready' && latestQuiz === null)) {
    return { ...summary, status: blocked('assessment_not_published') };
  }
  return summary;
}

export function getPracticePage(deps: Deps, expertId: string, target: AssessmentTarget) {
  if (!demoAllowed(deps.env)) return Promise.reject(unavailableAttempt());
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
      if (owner === undefined) throw unavailableAttempt();
      return readPage(tx, deps, expertId, target, await assessmentClock(tx));
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

async function lockPracticeRows(
  tx: Tx,
  expertId: string,
  targetStepId: string,
  versionId?: string,
) {
  const open = await readOpenAttempts(tx, expertId);
  const stepIds = new Set([
    targetStepId,
    ...open.flatMap(({ stepId }) => (stepId === null ? [] : [stepId])),
  ]);
  const steps = (
    await Promise.all([...stepIds].map((stepId) => readTestSteps(tx, expertId, { stepId })))
  ).flat();
  await lockTestStepParents(tx, expertId, steps, {
    assessmentIds: steps.flatMap(({ assessmentId }) =>
      assessmentId === null ? [] : [assessmentId],
    ),
    versionIds: [
      ...open.map((row) => row.versionId),
      ...(versionId === undefined ? [] : [versionId]),
    ],
    projectIds: open.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])),
  });
  if (open.length > 0) {
    await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(
        inArray(
          assessmentAttempts.id,
          open.map(({ id }) => id),
        ),
      )
      .orderBy(asc(assessmentAttempts.id))
      .for('no key update');
  }
}

async function limit(
  tx: Tx,
  env: Env,
  expertId: string,
  itemId: string,
  action: 'start' | 'answer',
) {
  const max = action === 'start' ? 12 : 120;
  await consumeRateLimit(
    { db: tx, env },
    { name: `practice.${action}_expert`, limit: max, windowSeconds: 60 },
    [expertId],
  );
  await consumeRateLimit(
    { db: tx, env },
    { name: `practice.${action}_item`, limit: max / 2, windowSeconds: 60 },
    [expertId, itemId],
  );
}

function unavailableAttempt() {
  return new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This practice attempt is unavailable.',
  });
}

class AssessmentVersionChanged extends Error {}

export async function startPractice(
  deps: Deps,
  expertId: string,
  target: AssessmentTarget,
): Promise<PracticePage> {
  if (!demoAllowed(deps.env)) throw unavailableAttempt();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await startPracticeOnce(deps, expertId, target);
    } catch (error) {
      if (!(error instanceof AssessmentVersionChanged)) throw error;
    }
  }
  throw new AppError({
    code: 'CONFLICT',
    reason: 'assessment_changed',
    message: 'The assessment changed. Check its status and try again.',
  });
}

function startPracticeOnce(deps: Deps, expertId: string, target: AssessmentTarget) {
  return retryableTransaction(deps.db, async (tx) => {
    const owner = await lockAttemptExpert(tx, expertId);
    if (owner?.status !== 'active' || owner.anonymizedAt !== null) throw unavailableAttempt();
    if (target.kind !== 'application_step')
      return readPage(tx, deps, expertId, target, await assessmentClock(tx));
    const [step] = await readTestSteps(tx, expertId, { stepId: target.applicationStepId });
    const versionId =
      step?.assessmentId == null
        ? undefined
        : (await readLatestAssessmentVersionQuota(tx, expertId, step.assessmentId))?.versionId;
    await lockPracticeRows(tx, expertId, target.applicationStepId, versionId);
    const open = await readOpenAttempts(tx, expertId);
    const asOf = await assessmentClock(tx);
    const status = await deps.seams.attemptProgress.getStartStatus(tx, { expertId, target, asOf });
    const same = open.find((attempt) => matchesTarget(attempt, target));
    if (same !== undefined) {
      const row = await readAttempt(tx, expertId, same.id);
      if (row !== undefined && hasAttemptReachedCutoff(row.dueAt, asOf)) {
        await settlePracticeAttempt(tx, deps.seams, row, asOf, {
          kind: 'cutoff',
          allowLegacy: true,
        });
      }
      return readPage(tx, deps, expertId, target, asOf);
    }
    if (status.status !== 'ready') return readPage(tx, deps, expertId, target, asOf);
    if (status.versionId !== versionId) throw new AssessmentVersionChanged();
    const check = await deps.seams.assessmentAccess.assertCanStart(tx, { expertId, target, asOf });
    const version = await quizVersion(tx, status.versionId);
    if (!check.ok || version === null) return readPage(tx, deps, expertId, target, asOf);
    if (open.some(({ projectId, stepId }) => projectId !== null || stepId === null)) {
      return {
        ...(await readPage(tx, deps, expertId, target, asOf)),
        status: { status: 'ops_required', reason: 'access_ended' } satisfies StartStatus,
      };
    }
    const { binding } = check;
    await limit(tx, deps.env, expertId, target.applicationStepId, 'start');
    // A replacement and the end of the inaccessible sitting commit together.
    for (const prior of open) {
      await tx
        .update(assessmentAttempts)
        .set({
          status: 'expired',
          awaiting: null,
          endedAt: asOf,
          endReason: 'access_ended',
        })
        .where(eq(assessmentAttempts.id, prior.id));
      await queueAttemptChange(tx, prior.id);
    }
    const id = newId();
    await tx.insert(assessmentAttempts).values({
      id,
      expertId,
      assessmentId: binding.assessmentId,
      assessmentVersionId: status.versionId,
      applicationStepId: binding.applicationStepId,
      applicationId: binding.applicationId,
      attemptNumber: await nextAssessmentAttemptNumber(tx, expertId, binding.assessmentId),
      startedAt: asOf,
      dueAt: new Date(asOf.getTime() + version.timeLimitSeconds * 1000),
      awaiting: 'expert',
      responses: initialAnswers,
    });
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      type: 'assessment_attempt.started',
      subjectType: 'assessment_attempt',
      subjectId: id,
      expertId,
      payload: { assessmentId: binding.assessmentId, assessmentKind: 'quiz' },
    });
    await queueAttemptChange(tx, id);
    const [delay] = await tx
      .select({
        seconds: sql<number>`ceil(extract(epoch FROM (${assessmentAttemptCutoffSql(assessmentAttempts.dueAt)} - transaction_timestamp())))::integer`,
      })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, id));
    if (delay === undefined) throw new Error('Practice cutoff is unavailable');
    await queueAttemptChange(tx, id, delay.seconds);
    return readPage(tx, deps, expertId, target, asOf);
  });
}

type Settle = { kind: 'cutoff'; allowLegacy?: true } | { kind: 'submit' };

async function settlePracticeAttempt(
  tx: Tx,
  seams: Deps['seams'],
  row: AttemptRow,
  asOf: Date,
  command: Settle,
) {
  const { attempt, dueAt } = row;
  if (
    attempt.status !== 'in_progress' ||
    attempt.projectId !== null ||
    attempt.applicationStepId === null
  )
    return;
  const saved = savedAnswers(
    attempt.responses,
    command.kind !== 'cutoff' || command.allowLegacy === true,
  );
  const version = await quizVersion(tx, attempt.assessmentVersionId);
  if (saved === null || version === null) return;
  const timedOut = hasAttemptReachedCutoff(dueAt, asOf);
  if (command.kind === 'cutoff' && !timedOut) return;
  const access = await seams.assessmentAccess.assertCanContinue(tx, {
    expertId: attempt.expertId,
    attemptId: attempt.id,
    asOf,
  });
  const submittedAt = timedOut ? assessmentAttemptCutoffSql(assessmentAttempts.dueAt) : asOf;
  if (!access.ok || (timedOut && Object.keys(saved.answers).length === 0)) {
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'expired',
        awaiting: null,
        endReason: access.ok ? 'time_limit' : 'access_ended',
        endedAt: access.ok ? submittedAt : asOf,
        responses: saved,
      })
      .where(eq(assessmentAttempts.id, attempt.id));
  } else {
    const endReason: 'time_limit' | 'handed_in' = timedOut ? 'time_limit' : 'handed_in';
    const { score, passed } = gradePracticeQuiz(version.quiz, saved.answers, version.passScore);
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'graded',
        awaiting: null,
        submittedAt,
        endedAt: submittedAt,
        gradedAt: asOf,
        endReason,
        autoScore: score,
        finalScore: score,
        passed,
        responses: saved,
      })
      .where(eq(assessmentAttempts.id, attempt.id));
    const event = {
      subjectType: 'assessment_attempt' as const,
      subjectId: attempt.id,
      expertId: attempt.expertId,
    };
    const payload = {
      assessmentId: attempt.assessmentId,
      assessmentKind: 'quiz' as const,
      endReason,
    };
    await recordModuleEvent(tx, events, {
      ...event,
      actor: timedOut ? null : { id: attempt.expertId, role: 'expert' },
      type: 'assessment_attempt.submitted',
      payload,
    });
    await recordModuleEvent(tx, events, {
      ...event,
      actor: null,
      type: 'assessment_attempt.graded',
      payload: { ...payload, passed },
    });
  }
  await queueAttemptChange(tx, attempt.id);
}

export async function closePracticeAtCutoff(
  tx: Tx,
  seams: Deps['seams'],
  {
    attemptId,
    expertId,
    asOf,
  }: {
    attemptId: string;
    expertId: string;
    asOf: Date;
  },
) {
  const row = await readAttempt(tx, expertId, attemptId);
  if (row !== undefined) await settlePracticeAttempt(tx, seams, row, asOf, { kind: 'cutoff' });
}

type AttemptCommand =
  | { kind: 'submit'; revision: number }
  | { kind: 'save'; revision: number; answers: PracticeAnswers };

export function updatePractice(
  deps: Deps,
  expertId: string,
  attemptId: string,
  command: AttemptCommand,
) {
  if (!demoAllowed(deps.env)) return Promise.reject(unavailableAttempt());
  return retryableTransaction(deps.db, async (tx) => {
    const owner = await lockAttemptExpert(tx, expertId);
    if (owner?.status !== 'active' || owner.anonymizedAt !== null) throw unavailableAttempt();
    const initial = await readAttempt(tx, expertId, attemptId);
    if (initial?.attempt.applicationStepId == null || initial.attempt.projectId !== null)
      throw unavailableAttempt();
    const [step] = await readTestSteps(tx, expertId, { stepId: initial.attempt.applicationStepId });
    if (step?.kind !== 'assessment') throw unavailableAttempt();
    await lockTestStepParents(tx, expertId, [step], {
      assessmentIds: [initial.attempt.assessmentId],
      versionIds: [initial.attempt.assessmentVersionId],
    });
    const [locked] = await tx
      .select({ id: assessmentAttempts.id })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId))
      .orderBy(asc(assessmentAttempts.id))
      .for('no key update');
    if (locked === undefined) throw unavailableAttempt();
    const row = await readAttempt(tx, expertId, attemptId);
    if (row === undefined) throw unavailableAttempt();
    const asOf = await assessmentClock(tx);
    const saved = savedAnswers(row.attempt.responses, row.attempt.status === 'in_progress');
    if (saved === null) throw unavailableAttempt();
    const respond = (
      row: AttemptRow,
      saved: SavedAnswers,
      outcome: 'saved' | 'conflict' | 'closed',
    ) => ({ attempt: attemptView(row, saved, asOf), outcome });
    if (row.attempt.status !== 'in_progress') return respond(row, saved, 'closed');

    if (hasAttemptReachedCutoff(row.dueAt, asOf)) {
      await settlePracticeAttempt(tx, deps.seams, row, asOf, { kind: 'cutoff', allowLegacy: true });
    } else {
      const check = await deps.seams.assessmentAccess.assertCanContinue(tx, {
        expertId,
        attemptId,
        asOf,
      });
      if (!check.ok) {
        await settlePracticeAttempt(tx, deps.seams, row, asOf, { kind: 'submit' });
      } else {
        const same =
          command.kind === 'save' &&
          Object.keys(saved.answers).length === Object.keys(command.answers).length &&
          Object.entries(saved.answers).every(([key, answer]) => command.answers[key] === answer);
        if (same) return respond(row, saved, 'saved');
        if (command.revision !== saved.revision) return respond(row, saved, 'conflict');
        await limit(tx, deps.env, expertId, attemptId, 'answer');
        if (command.kind === 'submit') {
          await settlePracticeAttempt(tx, deps.seams, row, asOf, { kind: 'submit' });
        } else {
          const version = await quizVersion(tx, row.attempt.assessmentVersionId);
          if (version === null || !validatePracticeAnswers(version.quiz, command.answers)) {
            throw new AppError({
              code: 'BAD_REQUEST',
              reason: 'invalid_input',
              message: 'Choose an answer from the practice quiz.',
            });
          }
          const next: SavedAnswers = {
            ...saved,
            revision: saved.revision + 1,
            answers: command.answers,
          };
          await tx
            .update(assessmentAttempts)
            .set({ responses: next })
            .where(eq(assessmentAttempts.id, attemptId));
          await queueAttemptChange(tx, attemptId);
          return respond(row, next, 'saved');
        }
      }
    }
    const finished = await readAttempt(tx, expertId, attemptId);
    if (finished === undefined || finished.attempt.status === 'in_progress')
      throw unavailableAttempt();
    return respond(finished, saved, 'closed');
  });
}
