import type { Env } from '@aptura/config';
import {
  applicationSteps,
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessments,
  assessmentTimestampText,
  assessmentVersions,
  jobSteps,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, eq, isNull } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import type { Seams } from '../../seams.js';
import { readContent, readSavedAnswers } from './content/quiz.js';

export type QuizDeps = {
  db: Db;
  env: Env;
  seams: Pick<Seams, 'assessmentAccess' | 'attemptProgress'>;
};

/**
 * The only attempts this module delivers: a quiz on an application's
 * `assessment` step. Written tests, interviews, project tests and erased
 * experts never match. Use it in a query that joins every table it names.
 */
export const isQuizAttempt = and(
  eq(assessments.kind, 'quiz'),
  eq(jobSteps.kind, 'assessment'),
  isNull(assessmentAttempts.projectId),
  isNull(users.anonymizedAt),
);

/** A quiz attempt, the version it is pinned to, and its exact saved deadline. */
export async function readQuizAttempt(tx: Tx, attemptId: string, expertId?: string) {
  const [row] = await tx
    .select({
      attempt: assessmentAttempts,
      stepId: applicationSteps.id,
      // `attempt.dueAt` has lost its microseconds.
      dueAt: assessmentTimestampText<string | null>(assessmentAttempts.dueAt),
      delivery: assessmentAttemptDelivery,
      assessmentTitle: assessments.title,
      kind: assessments.kind,
      rawContent: assessmentVersions.content,
      /** Results wait for an ops review before anything is saved or shown. */
      holdResultsForReview: assessmentVersions.holdResultsForReview,
      rules: {
        passScore: assessmentVersions.passScore,
        maxAttempts: assessmentVersions.maxAttempts,
        retakeCooldownHours: assessmentVersions.retakeCooldownHours,
        timeLimitSeconds: assessmentVersions.timeLimitSeconds,
        resultValidDays: assessmentVersions.resultValidDays,
      },
    })
    .from(assessmentAttempts)
    .innerJoin(users, eq(users.id, assessmentAttempts.expertId))
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .innerJoin(
      assessmentVersions,
      eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
    )
    .innerJoin(applicationSteps, eq(applicationSteps.id, assessmentAttempts.applicationStepId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .leftJoin(
      assessmentAttemptDelivery,
      eq(assessmentAttemptDelivery.attemptId, assessmentAttempts.id),
    )
    .where(
      and(
        eq(assessmentAttempts.id, attemptId),
        expertId === undefined ? undefined : eq(assessmentAttempts.expertId, expertId),
        isQuizAttempt,
      ),
    );
  if (row === undefined) return null;
  const { rawContent, ...rest } = row;
  const content = readContent(row.kind, rawContent);
  return {
    ...rest,
    title: content?.title ?? row.assessmentTitle,
    content,
    saved: readSavedAnswers(row.attempt.responses, content),
  };
}
export type QuizRow = NonNullable<Awaited<ReturnType<typeof readQuizAttempt>>>;

export const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This quiz is not available.',
  });

export const requestIdReused = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'request_id_reused',
    message: 'This request was already used for something else. Reload the page and try again.',
  });

export const versionNotAvailable = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'version_not_available',
    message: 'This quiz cannot be shown right now.',
  });

const LIMITS = { start: 60, answer: 240 };

/** Call it last, once nothing else can refuse the write. Its count rolls back with the write. */
export async function limitWrites(
  tx: Tx,
  env: Env,
  action: keyof typeof LIMITS,
  expertId: string,
  itemId: string,
): Promise<void> {
  const limit = LIMITS[action];
  for (const [name, subject] of [
    ['expert', [expertId]],
    ['item', [expertId, itemId]],
  ] as const) {
    await consumeRateLimit(
      { db: tx, env },
      { name: `assessment.${action}_${name}`, limit, windowSeconds: 60 },
      subject,
    );
  }
}
