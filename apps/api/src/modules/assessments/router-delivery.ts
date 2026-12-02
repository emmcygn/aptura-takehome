import { z } from 'zod';
import { expertProcedure, router } from '../../trpc.js';
import { getAttempt, saveAnswers, submitAttempt } from './answers.js';
import * as api from './api-types.js';
import { getResult, listMine } from './results.js';
import { getStart, startAttempt } from './start.js';

const byAttempt = z.strictObject({ attemptId: api.uuid });

/** Expert. Reads that can close an overdue attempt are mutations. */
export const deliveryRouter = router({
  getStart: expertProcedure
    .input(z.strictObject({ target: api.assessmentTarget }))
    .output(api.startView)
    .mutation(({ ctx, input }) => getStart(ctx, ctx.user.id, input.target)),
  start: expertProcedure
    .input(z.strictObject({ target: api.assessmentTarget, requestId: api.uuid }))
    .output(api.startResult)
    .mutation(({ ctx, input }) => startAttempt(ctx, ctx.user.id, input)),
  getAttempt: expertProcedure
    .input(byAttempt)
    .output(api.attemptView)
    .mutation(({ ctx, input }) => getAttempt(ctx, ctx.user.id, input.attemptId)),
  saveAnswers: expertProcedure
    .input(
      byAttempt.extend({
        saveId: api.uuid,
        baseRevision: z.int().nonnegative(),
        changes: api.answerChanges,
      }),
    )
    .output(api.saveResult)
    .mutation(({ ctx, input }) => saveAnswers(ctx, ctx.user.id, input)),
  submit: expertProcedure
    .input(byAttempt.extend({ revision: z.int().nonnegative() }))
    .output(api.submitResult)
    .mutation(({ ctx, input }) => submitAttempt(ctx, ctx.user.id, input)),
  getResult: expertProcedure
    .input(byAttempt)
    .output(api.resultView)
    .mutation(({ ctx, input }) => getResult(ctx, ctx.user.id, input.attemptId)),
  listMine: expertProcedure
    .input(api.myAssessmentsInput)
    .output(api.myAssessments)
    .query(({ ctx, input }) => listMine(ctx, ctx.user.id, input.cursor)),
});
