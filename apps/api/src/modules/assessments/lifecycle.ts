import {
  assessmentAttemptCutoffSql,
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentClock,
  assessmentDecisions,
  type Tx,
} from '@aptura/db';
import { eq, sql, type SQL } from 'drizzle-orm';
import { hasAttemptReachedCutoff, type AssessmentAccess } from '../../contracts/attempts.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import {
  lockAttemptExpert,
  lockTestStepParents,
  queueAttemptChange,
  readTestSteps,
} from '../../core/steps.js';
import { hasSavedAnswer } from './content/quiz.js';
import { events } from './events.js';
import { isPassed, markQuiz } from './marking.js';
import { readQuizAttempt, type QuizRow } from './rows.js';

/*
 * How a quiz attempt is locked, closed and marked. The pages, the worker and
 * recovery all use these, so they share one lock order and one cutoff.
 */

const MAX_MARKING_TRIES = 3;
const MAX_JOB_DELAY_SECONDS = 30 * 24 * 60 * 60;

export type LockedQuiz = QuizRow & { ownerActive: boolean };

/**
 * Locks the expert, then the attempt's parents, the attempt and its delivery
 * row, and reads it again. Call it before taking any other lock. Null if this
 * is not a quiz attempt, belongs to another expert, or that expert was erased.
 */
export async function lockAttempt(
  tx: Tx,
  input: { attemptId: string; expertId?: string },
): Promise<LockedQuiz | null> {
  const { attemptId } = input;
  const found = await readQuizAttempt(tx, attemptId, input.expertId);
  if (found === null) return null;
  const { expertId, assessmentId, assessmentVersionId } = found.attempt;
  const owner = await lockAttemptExpert(tx, expertId);
  if (owner === null || owner.anonymizedAt !== null) return null;
  const steps = await readTestSteps(tx, expertId, { stepId: found.stepId });
  await lockTestStepParents(tx, expertId, steps, {
    assessmentIds: [
      assessmentId,
      ...steps.flatMap((step) => (step.assessmentId === null ? [] : [step.assessmentId])),
    ],
    versionIds: [assessmentVersionId],
    stabilizeOrder: true,
  });
  await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, attemptId))
    .for('no key update');
  await tx
    .select({ id: assessmentAttemptDelivery.attemptId })
    .from(assessmentAttemptDelivery)
    .where(eq(assessmentAttemptDelivery.attemptId, attemptId))
    .for('no key update');
  const row = await readQuizAttempt(tx, attemptId, expertId);
  return row === null ? null : { ...row, ownerActive: owner.status === 'active' };
}

/**
 * Whether the expert may still work on this open attempt. Pages check it
 * before every write, including closing an attempt whose time is up.
 */
export async function canWork(
  tx: Tx,
  access: AssessmentAccess,
  { attempt, stepId }: QuizRow,
  asOf: Date,
): Promise<boolean> {
  const { expertId, id: attemptId } = attempt;
  const [target] = await readTestSteps(tx, expertId, { stepId });
  const status = target?.step.status;
  if (status === undefined || status === 'locked' || status === 'waived') return false;
  return (await access.assertCanContinue(tx, { expertId, attemptId, asOf })).ok;
}

/** Queues the check at the attempt's saved cutoff. Recovery covers one beyond the longest delay. */
export async function queueCloseCheck(tx: Tx, attemptId: string): Promise<void> {
  const [row] = await tx
    .select({
      seconds: sql<number>`least(${MAX_JOB_DELAY_SECONDS}::bigint, greatest(0, ceil(extract(epoch FROM
        ${assessmentAttemptCutoffSql(assessmentAttempts.dueAt)} - transaction_timestamp()))))::integer`,
    })
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, attemptId));
  if (row === undefined) throw new Error('The attempt does not exist');
  await queueAttemptChange(tx, attemptId, row.seconds);
}

/** The exact generation and try are in the key, so each try is only queued once. */
function queueMarking(
  tx: Tx,
  payload: { attemptId: string; generation: number; tryNumber: number },
) {
  const { attemptId, generation, tryNumber } = payload;
  return enqueueInTx(tx, 'assessment.mark_attempt', payload, {
    dedupeKey: `mark-attempt:${attemptId}:${generation}:${tryNumber}`,
    delaySeconds: (tryNumber - 1) * 5,
  });
}

/** Null if marking fails. It only reads what was saved, so it can't break the transaction. */
function gradeAnswers({ content, saved, rules }: QuizRow) {
  try {
    if (content === null || saved === null) return null;
    const score = markQuiz(content, saved.answers);
    return { score, passed: isPassed(score, rules.passScore) };
  } catch {
    return null;
  }
}

/**
 * A handed-in fail on a version that holds fails for review. Only the machine
 * score is kept, for ops; nothing says passed or failed until a person
 * releases it. Passes are never held.
 */
async function holdForReview(
  tx: Tx,
  attemptId: string,
  grade: Grade,
  handedIn?: { endReason: HandIn['endReason']; submittedAt: HandIn['submittedAt'] },
) {
  await tx
    .update(assessmentAttempts)
    .set({
      status: 'submitted',
      awaiting: 'ops',
      autoScore: grade.score,
      // Drizzle leaves undefined fields out, so a re-mark keeps the hand-in times.
      submittedAt: handedIn?.submittedAt,
      endedAt: handedIn?.submittedAt,
      endReason: handedIn?.endReason,
    })
    .where(eq(assessmentAttempts.id, attemptId));
}

const subject = ({ attempt }: QuizRow) => ({
  subjectType: 'assessment_attempt' as const,
  subjectId: attempt.id,
  expertId: attempt.expertId,
});

type Grade = NonNullable<ReturnType<typeof gradeAnswers>>;
type HandIn = { endReason: 'handed_in' | 'time_limit'; submittedAt: Date | SQL };

/** The history row and event for a grade that was just saved on the attempt. */
async function recordGrade(
  tx: Tx,
  row: QuizRow,
  { score, passed }: Grade,
  endReason: HandIn['endReason'],
) {
  const { id: attemptId, expertId, assessmentId } = row.attempt;
  await tx
    .insert(assessmentDecisions)
    .values({ attemptId, expertId, revision: 1, source: 'answer_key', score, passed });
  await recordModuleEvent(tx, events, {
    ...subject(row),
    actor: null,
    type: 'assessment_attempt.graded',
    payload: { assessmentId, assessmentKind: 'quiz', endReason, passed },
  });
}

/**
 * Hands in an open attempt with the answers saved on it, and marks it. If
 * marking fails, the answers are still handed in and a job tries again.
 */
export async function handIn(
  tx: Tx,
  row: QuizRow,
  { endReason, submittedAt }: HandIn,
  asOf: Date,
): Promise<void> {
  const { id: attemptId, expertId, assessmentId } = row.attempt;
  const grade = gradeAnswers(row);
  const ended = eq(assessmentAttempts.id, attemptId);
  // Write each status out in full, so the boundary test can see neither is a void.
  // Only a fail waits for a person (compliance C6). A pass is shared at once.
  const held = grade !== null && !grade.passed && row.holdResultsForReview;
  if (held) {
    await holdForReview(tx, attemptId, grade, { endReason, submittedAt });
  } else if (grade === null) {
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'submitted',
        awaiting: 'system',
        submittedAt,
        endedAt: submittedAt,
        endReason,
      })
      .where(ended);
  } else {
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'graded',
        awaiting: null,
        submittedAt,
        endedAt: submittedAt,
        endReason,
        gradedAt: asOf,
        autoScore: grade.score,
        finalScore: grade.score,
        passed: grade.passed,
      })
      .where(ended);
  }
  await recordModuleEvent(tx, events, {
    ...subject(row),
    actor: endReason === 'handed_in' ? { id: expertId, role: 'expert' } : null,
    type: 'assessment_attempt.submitted',
    payload: { assessmentId, assessmentKind: 'quiz', endReason },
  });
  if (grade === null) {
    // The job counts its tries here. An older attempt may not have this row yet.
    await tx
      .insert(assessmentAttemptDelivery)
      .values({
        attemptId,
        expertId,
        originalTimeLimitSeconds: row.rules.timeLimitSeconds,
      })
      .onConflictDoNothing();
    await queueMarking(tx, {
      attemptId,
      generation: row.delivery?.markGeneration ?? 0,
      tryNumber: (row.delivery?.markTries ?? 0) + 1,
    });
  } else if (!held) {
    await recordGrade(tx, row, grade, endReason);
  }
  await queueAttemptChange(tx, attemptId);
}

/**
 * Closes a locked attempt at or after its cutoff and queues its one change.
 * Returns whether it closed. `asOf` must be read after every lock. A sample
 * record is never closed, because its answers were never saved.
 */
export async function closeIfDue(
  tx: Tx,
  access: AssessmentAccess,
  row: QuizRow,
  asOf: Date,
): Promise<boolean> {
  const { attempt, saved } = row;
  if (attempt.status !== 'in_progress' || saved === null) return false;
  if (!hasAttemptReachedCutoff(row.dueAt, asOf)) return false;
  const { id: attemptId, expertId } = attempt;
  const allowed = (await access.assertCanContinue(tx, { expertId, attemptId, asOf })).ok;
  const cutoff = assessmentAttemptCutoffSql(assessmentAttempts.dueAt);
  if (allowed && hasSavedAnswer(saved.answers)) {
    await handIn(tx, row, { endReason: 'time_limit', submittedAt: cutoff }, asOf);
    return true;
  }
  await tx
    .update(assessmentAttempts)
    .set({
      status: 'expired',
      awaiting: null,
      endReason: allowed ? 'time_limit' : 'access_ended',
      endedAt: allowed ? cutoff : asOf,
    })
    .where(eq(assessmentAttempts.id, attemptId));
  await queueAttemptChange(tx, attemptId);
  return true;
}

/** For the reconcile job. It already holds the expert, the parents and the attempt. */
export async function closeAtCutoff(
  tx: Tx,
  access: AssessmentAccess,
  input: { attemptId: string; expertId: string; asOf: Date },
): Promise<void> {
  const row = await readQuizAttempt(tx, input.attemptId, input.expertId);
  if (row !== null) await closeIfDue(tx, access, row, input.asOf);
}

/**
 * One marking try on a locked attempt. Only the next expected try in the
 * current generation counts, so a repeated or old job changes nothing.
 */
export async function tryMarking(
  tx: Tx,
  row: QuizRow,
  job: { generation: number; tryNumber: number },
): Promise<void> {
  const { attempt, delivery } = row;
  const { id: attemptId, endReason } = attempt;
  if (attempt.status !== 'submitted' || attempt.awaiting !== 'system' || delivery === null) return;
  if (endReason !== 'handed_in' && endReason !== 'time_limit') return;
  if (job.generation !== delivery.markGeneration || job.tryNumber !== delivery.markTries + 1) {
    return;
  }
  const [decided] = await tx
    .select({ id: assessmentDecisions.id })
    .from(assessmentDecisions)
    .where(eq(assessmentDecisions.attemptId, attemptId))
    .limit(1);
  if (decided !== undefined) return;

  const grade = gradeAnswers(row);
  if (grade !== null && !grade.passed && row.holdResultsForReview) {
    await holdForReview(tx, attemptId, grade);
    await queueAttemptChange(tx, attemptId);
    return;
  }
  if (grade !== null) {
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'graded',
        awaiting: null,
        gradedAt: await assessmentClock(tx),
        autoScore: grade.score,
        finalScore: grade.score,
        passed: grade.passed,
      })
      .where(eq(assessmentAttempts.id, attemptId));
    await recordGrade(tx, row, grade, endReason);
    await queueAttemptChange(tx, attemptId);
    return;
  }
  if (job.tryNumber < MAX_MARKING_TRIES) {
    await tx
      .update(assessmentAttemptDelivery)
      .set({ markTries: job.tryNumber })
      .where(eq(assessmentAttemptDelivery.attemptId, attemptId));
    await queueMarking(tx, { ...job, attemptId, tryNumber: job.tryNumber + 1 });
    return;
  }
  await tx
    .update(assessmentAttempts)
    .set({ awaiting: 'ops', failureCode: 'marking_failed' })
    .where(eq(assessmentAttempts.id, attemptId));
  await tx
    .update(assessmentAttemptDelivery)
    .set({ markTries: job.tryNumber })
    .where(eq(assessmentAttemptDelivery.attemptId, attemptId));
  await queueAttemptChange(tx, attemptId);
}
