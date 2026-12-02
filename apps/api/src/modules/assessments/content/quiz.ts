import type { AssessmentKind } from '@aptura/db';
import { z } from 'zod';
import {
  answerMap,
  expertContent,
  type AnswerChanges,
  type AnswerMap,
  type ExpertContent,
} from '../api-types.js';

const itemId = z.string().min(1).max(64);
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => value.trim() !== '');

const quizContent = z
  .strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal('quiz'),
    /** Job-built quizzes pin their display title with the version. */
    title: text(160).optional(),
    instructions: z.string().max(4_000),
    items: z
      .array(
        z.strictObject({
          id: itemId,
          type: z.enum(['single', 'multiple']),
          prompt: text(4_000),
          points: z.number().positive().max(100),
          options: z
            .array(z.strictObject({ id: itemId, text: text(1_000) }))
            .min(2)
            .max(10),
          correctOptionIds: z.array(itemId).min(1).max(10),
        }),
      )
      .min(1)
      .max(50),
  })
  .refine(({ items }) => isUnique(items.map(({ id }) => id)))
  .refine(({ items }) =>
    items.every(({ type, options, correctOptionIds }) => {
      const ids = new Set(options.map(({ id }) => id));
      return (
        ids.size === options.length &&
        isUnique(correctOptionIds) &&
        correctOptionIds.every((id) => ids.has(id)) &&
        (type === 'multiple' || correctOptionIds.length === 1)
      );
    }),
  );
export type QuizContent = z.infer<typeof quizContent>;

/** The shape of quizzes published before version 1. `answer` is the index of the correct choice. */
const legacyQuiz = z.object({
  questions: z
    .array(
      z.strictObject({
        id: itemId,
        prompt: text(4_000),
        options: z.array(text(1_000)).min(2).max(10),
        answer: z.int().nonnegative(),
      }),
    )
    .min(1)
    .max(50),
});

function isUnique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const legacyOptionId = (index: number) => `o${index + 1}`;

/**
 * Saved content this build can deliver, or null. Published versions never
 * change, so older shapes are read here rather than rewritten.
 */
export function readContent(kind: AssessmentKind, raw: unknown): QuizContent | null {
  if (kind !== 'quiz') return null;
  const current = quizContent.safeParse(raw);
  if (current.success) return current.data;
  const legacy = legacyQuiz.safeParse(raw);
  if (!legacy.success) return null;
  const upgraded = quizContent.safeParse({
    schemaVersion: 1,
    kind: 'quiz',
    instructions: 'Choose one answer for each question.',
    items: legacy.data.questions.map(({ id, prompt, options, answer }) => ({
      id,
      type: 'single',
      prompt,
      points: 1,
      options: options.map((option, index) => ({ id: legacyOptionId(index), text: option })),
      correctOptionIds: [legacyOptionId(answer)],
    })),
  });
  return upgraded.success ? upgraded.data : null;
}

/** Copies named fields only. Keep it that way: experts must never get the answer key. */
export function toExpertContent(content: QuizContent): ExpertContent {
  return expertContent.parse({
    instructions: content.instructions,
    scenario: null,
    items: content.items.map(({ id, type, prompt, options }) => ({
      id,
      type,
      prompt,
      options: options.map((option) => ({ id: option.id, text: option.text })),
    })),
    criteria: [],
  });
}

/** Whether every change fits its question. It never looks at the correct answers. */
export function areValidChanges(content: QuizContent, changes: AnswerChanges): boolean {
  return Object.entries(changes).every(([id, answer]) => {
    const item = content.items.find((candidate) => candidate.id === id);
    if (item === undefined) return false;
    if (answer === null) return true;
    if (answer.type !== 'choices') return false;
    const known = new Set(item.options.map((option) => option.id));
    return (
      answer.optionIds.every((option) => known.has(option)) &&
      isUnique(answer.optionIds) &&
      (item.type === 'multiple' || answer.optionIds.length <= 1)
    );
  });
}

const isAnswered = (answer: AnswerMap[string]) =>
  answer.type === 'choices' && answer.optionIds.length > 0;

/** Cleared and blank answers are removed, so they never count as saved. */
export function applyAnswerChanges(saved: AnswerMap, changes: AnswerChanges): AnswerMap {
  const next = new Map(Object.entries(saved));
  for (const [id, answer] of Object.entries(changes)) {
    if (answer === null || !isAnswered(answer)) next.delete(id);
    else next.set(id, answer);
  }
  return Object.fromEntries(next);
}

/** Decides what a timeout does: with no saved answer, there is no result. */
export function hasSavedAnswer(answers: AnswerMap): boolean {
  return Object.values(answers).some(isAnswered);
}

const savedAnswers = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().nonnegative(),
  lastSaveId: z.uuid().nullable(),
  savedAt: z.iso.datetime().nullable(),
  answers: answerMap,
});
/** What `assessment_attempts.responses` holds. */
export type SavedAnswers = z.infer<typeof savedAnswers>;

export const emptyAnswers: SavedAnswers = Object.freeze({
  schemaVersion: 1,
  revision: 0,
  lastSaveId: null,
  savedAt: null,
  answers: {},
});

const practiceAnswers = z.strictObject({
  format: z.literal('practice_quiz_v1'),
  revision: z.int().nonnegative(),
  answers: z.record(itemId, z.int().nonnegative()),
});

/**
 * The expert's saved answers, or null for a sample record such as
 * `{ seeded: true }`, which must never be treated as a real hand-in.
 */
export function readSavedAnswers(raw: unknown, content: QuizContent | null): SavedAnswers | null {
  const current = savedAnswers.safeParse(raw);
  if (current.success) return current.data;
  if (z.strictObject({}).safeParse(raw).success) return emptyAnswers;
  const practice = practiceAnswers.safeParse(raw);
  if (!practice.success || content === null) return null;
  const answers: AnswerMap = Object.fromEntries(
    Object.entries(practice.data.answers).map(([id, index]) => [
      id,
      { type: 'choices' as const, optionIds: [legacyOptionId(index)] },
    ]),
  );
  return areValidChanges(content, answers)
    ? { ...emptyAnswers, revision: practice.data.revision, answers }
    : null;
}
