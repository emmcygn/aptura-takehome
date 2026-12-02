import { z } from 'zod';
import { readContent, type QuizContent } from './content/quiz.js';

const draftOption = z.strictObject({ text: z.string().max(1_000), correct: z.boolean() });
const draftQuestion = z.strictObject({
  prompt: z.string().max(4_000),
  options: z.array(draftOption).max(5),
});

/** Drafts may be incomplete. Publication applies the full assessment rules. */
export const jobQuizDraftInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  passMark: z.number().min(0).max(100),
  questions: z.array(draftQuestion).max(10),
  /** Hide live scoring: results wait for an ops review. Left out keeps what is saved. */
  holdForReview: z.boolean().optional(),
});
export type JobQuizDraftInput = z.infer<typeof jobQuizDraftInput>;

const draftEnvelope = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('job_quiz_draft'),
  title: z.string().trim().min(1).max(160),
  questions: z.array(draftQuestion).max(10),
});

export const toDraftEnvelope = (input: JobQuizDraftInput) => ({
  schemaVersion: 1 as const,
  kind: 'job_quiz_draft' as const,
  title: input.title,
  questions: input.questions,
});

export function readJobQuizDraft(
  raw: unknown,
): { title: string | null; questions: JobQuizDraftInput['questions'] } | null {
  const draft = draftEnvelope.safeParse(raw);
  if (draft.success) return { title: draft.data.title, questions: draft.data.questions };
  const published = readContent('quiz', raw);
  if (published === null) return null;
  return {
    title: published.title ?? null,
    questions: published.items.map((item) => ({
      prompt: item.prompt,
      options: item.options.map((option) => ({
        text: option.text,
        correct: item.correctOptionIds.includes(option.id),
      })),
    })),
  };
}

export type JobQuizValidationIssue =
  'question_count' | 'question_prompt' | 'option_count' | 'option_text' | 'correct_option_count';

export function validateJobQuiz(
  questions: JobQuizDraftInput['questions'],
): JobQuizValidationIssue[] {
  const issues = new Set<JobQuizValidationIssue>();
  if (questions.length < 3 || questions.length > 10) issues.add('question_count');
  for (const question of questions) {
    if (question.prompt.trim() === '') issues.add('question_prompt');
    if (question.options.length < 2 || question.options.length > 5) issues.add('option_count');
    if (question.options.some((option) => option.text.trim() === '')) issues.add('option_text');
    if (question.options.filter((option) => option.correct).length !== 1) {
      issues.add('correct_option_count');
    }
  }
  return [...issues];
}

export function toPublishedContent(input: JobQuizDraftInput): QuizContent | null {
  const { questions } = input;
  if (validateJobQuiz(questions).length > 0) return null;
  return readContent('quiz', {
    schemaVersion: 1,
    kind: 'quiz',
    title: input.title,
    instructions: 'Choose one answer for each question.',
    items: questions.map((question, questionIndex) => ({
      id: `q${questionIndex + 1}`,
      type: 'single',
      prompt: question.prompt.trim(),
      points: 1,
      options: question.options.map((option, optionIndex) => ({
        id: `q${questionIndex + 1}o${optionIndex + 1}`,
        text: option.text.trim(),
      })),
      correctOptionIds: question.options.flatMap((option, optionIndex) =>
        option.correct ? [`q${questionIndex + 1}o${optionIndex + 1}`] : [],
      ),
    })),
  });
}
