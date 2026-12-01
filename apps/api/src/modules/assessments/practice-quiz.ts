import { z } from 'zod';

const quizContent = z.object({
  questions: z
    .array(
      z.strictObject({
        id: z.string().regex(/^q[1-9][0-9]?$/),
        prompt: z.string().min(1).max(500),
        options: z.array(z.string().min(1).max(200)).min(2).max(6),
        answer: z.int().nonnegative(),
      }),
    )
    .min(1)
    .max(10),
});

type Quiz = z.infer<typeof quizContent>['questions'];
export type PracticeAnswers = Record<string, number>;

export const practiceAnswers = z
  .record(z.string().regex(/^q[1-9][0-9]?$/), z.int().min(0).max(5))
  .refine((answers) => Object.keys(answers).length <= 10);

export function readPracticeQuiz(content: unknown): Quiz | null {
  const quiz = quizContent.safeParse(content);
  if (!quiz.success) return null;
  const { questions } = quiz.data;
  if (
    new Set(questions.map(({ id }) => id)).size !== questions.length ||
    questions.some(({ answer, options }) => answer >= options.length)
  )
    return null;
  return questions;
}

export function publicPracticeQuestions(quiz: Quiz) {
  return quiz.map(({ id, prompt, options }) => ({ id, prompt, options }));
}

export function validatePracticeAnswers(quiz: Quiz, answers: PracticeAnswers): boolean {
  return Object.entries(answers).every(([id, answer]) => {
    const question = quiz.find((entry) => entry.id === id);
    return question !== undefined && answer < question.options.length;
  });
}

export function gradePracticeQuiz(quiz: Quiz, answers: PracticeAnswers, passScore: number) {
  const correct = quiz.filter(({ id, answer }) => answers[id] === answer).length;
  const score = Math.round((correct * 10_000) / quiz.length) / 100;
  return { score, passed: score >= passScore };
}
