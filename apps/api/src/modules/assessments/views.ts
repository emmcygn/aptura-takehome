import { getAttemptCutoff, type AssessmentAttempt } from '@aptura/db';
import * as api from './api-types.js';
import { emptyAnswers, toExpertContent } from './content/quiz.js';
import { versionNotAvailable, type QuizRow } from './rows.js';

/*
 * What the expert sees. Every view names its fields and is parsed by a strict
 * schema, so nothing else on a row can reach a reply.
 */

type AttemptState = api.AttemptProgressView['state'];

export function attemptState(
  attempt: Pick<AssessmentAttempt, 'status' | 'gradedAt' | 'passed'>,
  accessEnded: boolean,
): AttemptState {
  switch (attempt.status) {
    case 'in_progress':
      return accessEnded ? 'access_ended' : 'open';
    case 'submitted':
      return 'waiting';
    case 'voided':
      return 'cancelled';
    case 'graded':
    case 'expired':
      if (attempt.gradedAt === null || attempt.passed === null) return 'no_result';
      return attempt.passed ? 'passed' : 'not_passed';
  }
}

export function toProgress(row: QuizRow, asOf: Date, accessEnded = false): api.AttemptProgressView {
  const { attempt } = row;
  const saved = row.saved ?? emptyAnswers;
  return api.attemptProgress.parse({
    attemptId: attempt.id,
    state: attemptState(attempt, accessEnded),
    endReason: attempt.endReason === 'erased' ? null : attempt.endReason,
    revision: saved.revision,
    savedAt: saved.savedAt,
    answers: saved.answers,
    serverNow: asOf.toISOString(),
    dueAt: attempt.dueAt?.toISOString() ?? null,
    cutoffAt: getAttemptCutoff(row.dueAt)?.toISOString() ?? null,
  });
}

/** The questions, without the answer key. */
export function toQuestions({ content }: QuizRow): api.ExpertContent {
  if (content === null) throw versionNotAvailable();
  return toExpertContent(content);
}

export function toAttemptView(row: QuizRow, asOf: Date, accessEnded: boolean): api.AttemptView {
  return api.attemptView.parse({
    progress: toProgress(row, asOf, accessEnded),
    title: row.title,
    kind: row.kind,
    content: toQuestions(row),
    versionRules: row.rules,
  });
}

export const startPathOf = (stepId: string) => `/assessments/start/step/${stepId}`;
