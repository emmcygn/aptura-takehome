import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import { expertProcedure, router } from '../../trpc.js';
import { getPracticePage, startPractice, updatePractice } from './practice.js';
import { practiceAnswers } from './practice-quiz.js';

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
const practice = expertProcedure.use(({ ctx, next }) => {
  if (ctx.env.NODE_ENV === 'production') {
    throw new AppError({
      code: 'NOT_FOUND',
      reason: 'not_found',
      message: 'The practice quiz is unavailable.',
    });
  }
  return next();
});

export const assessmentsRouter = router({
  startPage: practice
    .input(target)
    .query(({ ctx, input }) => getPracticePage(ctx, ctx.user.id, input)),
  start: practice
    .input(target)
    .mutation(({ ctx, input }) => startPractice(ctx, ctx.user.id, input)),
  saveAnswers: practice
    .input(z.strictObject({ ...command, answers: practiceAnswers }))
    .mutation(({ ctx, input }) =>
      updatePractice(ctx, ctx.user.id, input.attemptId, {
        kind: 'save',
        revision: input.revision,
        answers: input.answers,
      }),
    ),
  submit: practice.input(z.strictObject(command)).mutation(({ ctx, input }) =>
    updatePractice(ctx, ctx.user.id, input.attemptId, {
      kind: 'submit',
      revision: input.revision,
    }),
  ),
});
