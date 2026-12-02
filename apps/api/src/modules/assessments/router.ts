import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { expertProcedure, router } from '../../trpc.js';
import type { getPracticePage, updatePractice } from './practice.js';
import { practiceAnswers } from './practice-quiz.js';
import { deliveryRouter } from './router-delivery.js';

const id = z.uuid().transform((value) => value.toLowerCase());
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('application_step'), applicationStepId: id }),
  z.strictObject({
    kind: z.literal('project_requirement'),
    projectId: id,
    assessmentId: id,
    consent: z.strictObject({ kind: z.enum(['offer', 'invitation']), id }),
  }),
]);
const command = { attemptId: id, revision: z.int().nonnegative() };

/*
 * The practice quiz is off in every environment. Its old page still
 * type-checks against these four routes, so they keep their input and output
 * types. They refuse before any input, service or database call.
 */
function refusePractice(): void {
  throw new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'The practice quiz is unavailable.',
  });
}
const practice = expertProcedure.use(({ next }) => {
  refusePractice();
  return next();
});
function unreachable<Output>(): Promise<Output> {
  return Promise.reject(new Error('The practice quiz is off'));
}
type PracticePage = Awaited<ReturnType<typeof getPracticePage>>;
type PracticeUpdate = Awaited<ReturnType<typeof updatePractice>>;

export const assessmentsRouter = router({
  delivery: deliveryRouter,
  startPage: practice.input(target).query(() => unreachable<PracticePage>()),
  start: practice.input(target).mutation(() => unreachable<PracticePage>()),
  saveAnswers: practice
    .input(z.strictObject({ ...command, answers: practiceAnswers }))
    .mutation(() => unreachable<PracticeUpdate>()),
  submit: practice.input(z.strictObject(command)).mutation(() => unreachable<PracticeUpdate>()),
});
