import type { AnswerMap } from './api-types.js';
import type { QuizContent } from './content/quiz.js';

/**
 * A score from 0 to 100, to two decimal places. Multiple-choice answers must
 * match exactly. Every question and choice is compared, with no early exit, so
 * the work done does not depend on the answer key.
 */
export function markQuiz(content: QuizContent, answers: AnswerMap): number {
  let earned = 0;
  let total = 0;
  for (const item of content.items) {
    const answer = Object.hasOwn(answers, item.id) ? answers[item.id] : undefined;
    const chosen = new Set(answer?.type === 'choices' ? answer.optionIds : []);
    const correct = new Set(item.correctOptionIds);
    let differences = 0;
    for (const { id } of item.options) {
      differences += Number(chosen.has(id) !== correct.has(id));
    }
    earned += item.points * Number(differences === 0);
    total += item.points;
  }
  return total === 0 ? 0 : Math.round((earned * 10_000) / total) / 100;
}

/** Compares the rounded score that is saved, so the result always matches it. */
export function isPassed(score: number, passScore: number): boolean {
  return score >= passScore;
}
