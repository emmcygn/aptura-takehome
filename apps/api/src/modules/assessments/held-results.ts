import {
  applications,
  assessmentAttempts,
  assessmentClock,
  assessmentDecisions,
  assessments,
  assessmentVersions,
  jobs,
  lockUserRows,
  users,
  type Db,
} from '@aptura/db';
import { and, eq, ilike, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import {
  cappedCount,
  clampLimit,
  containsPattern,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../core/paging.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { queueAttemptChange } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { lockAttempt } from './lifecycle.js';

const failure = (code: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', reason: string, message: string) =>
  new AppError({ code, reason, message });

export type ReleaseInput = {
  attemptId: string;
  requestId: string;
  passed: boolean;
  /**
   * Kept with the decision, for the team. Required to release a fail (compliance C63). The expert
   * is not shown it in the app, but it is part of their record if they ask for their data.
   */
  note?: string | undefined;
};

/** The shortest note that can explain a fail. */
export const FAIL_NOTE_MIN = 10;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * How much of the quiz they answered, from the saved answers and the pinned content. Reads the
 * JSON loosely, so an older shape gives nulls rather than an error.
 */
export function answerSummary(
  content: unknown,
  responses: unknown,
): { questions: number | null; answered: number } {
  const saved =
    isRecord(responses) && isRecord(responses['answers']) ? responses['answers'] : responses;
  const answered = isRecord(saved)
    ? Object.values(saved).filter((value) => value !== null && value !== undefined).length
    : 0;
  const items = isRecord(content) ? (content['items'] ?? content['questions']) : undefined;
  return { questions: Array.isArray(items) ? items.length : null, answered };
}

/**
 * Ops releases the result of an attempt held for review (`hold_results_for_review`).
 * Ops decides pass or fail; the machine score saved at hand-in is kept as the score.
 * Repeating the same request returns the saved outcome.
 */
export function releaseHeldResult(
  deps: { db: Db },
  actorId: string,
  input: ReleaseInput,
): Promise<{ attemptId: string; passed: boolean }> {
  if (!input.passed && (input.note?.trim().length ?? 0) < FAIL_NOTE_MIN) {
    return Promise.reject(
      new AppError({
        code: 'BAD_REQUEST',
        reason: 'note_required',
        message: `Say why this is a fail, in at least ${FAIL_NOTE_MIN} characters.`,
      }),
    );
  }
  return retryableTransaction(deps.db, async (tx) => {
    // Users first: find the expert, then lock both users in ID order.
    const [found] = await tx
      .select({ expertId: assessmentAttempts.expertId })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, input.attemptId));
    if (found === undefined)
      throw failure('NOT_FOUND', 'not_found', 'This attempt is unavailable.');
    await lockUserRows(tx, [found.expertId], [], [actorId]);
    const [actor] = await tx
      .select({ role: users.role, status: users.status, anonymizedAt: users.anonymizedAt })
      .from(users)
      .where(eq(users.id, actorId));
    if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
      throw failure('FORBIDDEN', 'ops_inactive', 'Your account cannot release results right now.');
    }

    const row = await lockAttempt(tx, { attemptId: input.attemptId });
    if (row === null) throw failure('NOT_FOUND', 'not_found', 'This attempt is unavailable.');
    const { attempt } = row;
    const [earlier] = await tx
      .select({ requestId: assessmentDecisions.requestId, passed: assessmentDecisions.passed })
      .from(assessmentDecisions)
      .where(eq(assessmentDecisions.attemptId, attempt.id))
      .limit(1);
    if (earlier !== undefined) {
      if (earlier.requestId === input.requestId) {
        return { attemptId: attempt.id, passed: earlier.passed };
      }
      throw failure('CONFLICT', 'already_released', 'This result was already released.');
    }
    const held =
      row.holdResultsForReview &&
      attempt.status === 'submitted' &&
      attempt.awaiting === 'ops' &&
      attempt.failureCode === null &&
      attempt.autoScore !== null;
    if (!held || attempt.autoScore === null) {
      throw failure('CONFLICT', 'not_held', 'This attempt is not waiting for a review.');
    }
    const score = attempt.autoScore;
    const endReason = attempt.endReason;
    if (endReason !== 'handed_in' && endReason !== 'time_limit') {
      throw failure('CONFLICT', 'not_held', 'This attempt is not waiting for a review.');
    }
    const asOf = await assessmentClock(tx);
    await tx
      .update(assessmentAttempts)
      .set({
        status: 'graded',
        awaiting: null,
        gradedAt: asOf,
        finalScore: score,
        passed: input.passed,
        reviewedBy: actorId,
        reviewedAt: asOf,
      })
      .where(eq(assessmentAttempts.id, attempt.id));
    await tx.insert(assessmentDecisions).values({
      attemptId: attempt.id,
      expertId: attempt.expertId,
      revision: 1,
      source: 'review',
      score,
      passed: input.passed,
      decidedBy: actorId,
      requestId: input.requestId,
      ...(input.note === undefined || input.note.trim() === ''
        ? {}
        : { internalNote: input.note.trim() }),
    });
    await recordModuleEvent(tx, events, {
      subjectType: 'assessment_attempt',
      subjectId: attempt.id,
      expertId: attempt.expertId,
      actor: { id: actorId, role: 'ops' },
      type: 'assessment_attempt.graded',
      payload: {
        assessmentId: attempt.assessmentId,
        assessmentKind: 'quiz',
        endReason,
        passed: input.passed,
      },
    });
    await queueAttemptChange(tx, attempt.id);
    return { attemptId: attempt.id, passed: input.passed };
  });
}

/** Oldest hand-in first, so the longest wait is at the top. Uses the grading-queue index. */
const HELD_ORDER: Keyset = {
  sort: assessmentAttempts.submittedAt,
  cast: 'timestamptz',
  id: assessmentAttempts.id,
  direction: 'asc',
};

/**
 * Ops: one page (25 by default) of attempts waiting for a review before their result is shared,
 * oldest first. Search matches the expert's name or the quiz title. The first page also carries
 * how many are waiting.
 */
export async function listHeldResults(
  db: Db,
  input: { cursor?: string | undefined; limit?: number; search?: string | undefined } = {},
) {
  const limit = clampLimit(input.limit, 25);
  const search = input.search?.trim();
  const waiting = and(
    eq(assessmentVersions.holdResultsForReview, true),
    eq(assessmentAttempts.status, 'submitted'),
    eq(assessmentAttempts.awaiting, 'ops'),
    isNull(assessmentAttempts.failureCode),
    isNotNull(assessmentAttempts.submittedAt),
    search
      ? or(
          ilike(users.fullName, containsPattern(search)),
          ilike(assessments.title, containsPattern(search)),
        )
      : undefined,
  );
  const rows = await db
    .select({
      pageKey: keysetKey(HELD_ORDER),
      attemptId: assessmentAttempts.id,
      expertName: users.fullName,
      title: assessments.title,
      jobTitle: jobs.title,
      autoScore: assessmentAttempts.autoScore,
      passScore: assessmentVersions.passScore,
      submittedAt: assessmentAttempts.submittedAt,
      endReason: assessmentAttempts.endReason,
      content: assessmentVersions.content,
      responses: assessmentAttempts.responses,
    })
    .from(assessmentAttempts)
    .innerJoin(users, eq(users.id, assessmentAttempts.expertId))
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .innerJoin(
      assessmentVersions,
      eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
    )
    .leftJoin(applications, eq(applications.id, assessmentAttempts.applicationId))
    .leftJoin(jobs, eq(jobs.id, applications.jobId))
    .where(and(waiting, keysetAfter(HELD_ORDER, input.cursor)))
    .orderBy(...keysetOrder(HELD_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.attemptId]);
  const total =
    input.cursor === undefined
      ? await cappedCount(
          db,
          db
            .select({ one: sql`1` })
            .from(assessmentAttempts)
            .innerJoin(users, eq(users.id, assessmentAttempts.expertId))
            .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
            .innerJoin(
              assessmentVersions,
              eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
            )
            .where(waiting),
        )
      : null;
  return {
    items: page.items.map(({ content, responses, pageKey: _pageKey, ...row }) => ({
      ...row,
      ...answerSummary(content, responses),
      autoScore: row.autoScore === null ? null : Number(row.autoScore),
      passScore: Number(row.passScore),
      suggestedPass: row.autoScore !== null && Number(row.autoScore) >= Number(row.passScore),
      submittedAt: row.submittedAt?.toISOString() ?? null,
    })),
    nextCursor: page.nextCursor,
    total,
  };
}
