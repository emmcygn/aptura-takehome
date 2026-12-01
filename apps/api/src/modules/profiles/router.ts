import { z } from 'zod';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { termOptions } from '../../talent/term-options.js';
import { tagSchema } from '../../talent/types.js';
import { expertProcedure, opsProcedure, router } from '../../trpc.js';
import { changeTerm, readMyTerms, readSharedTerms, unknownTerm } from './picker.js';

const changeInput = {
  expectedRevision: z.int().nonnegative(),
  field: z.enum(['skills', 'domains']),
  tag: tagSchema.or(
    z.string().transform((): never => {
      throw unknownTerm();
    }),
  ),
};
const termLimit = { name: 'profiles.change_term', limit: 30, windowSeconds: 15 * 60 };
/** Every change to an expert's own terms shares one limit. */
export const termProcedure = expertProcedure.use(async ({ ctx, next }) => {
  await consumeRateLimit(ctx, termLimit, [ctx.user.id.toLowerCase()]);
  checkRequestDeadline(ctx.deadline);
  return next();
});

/** Strand 2: profiles. Experts only see and change their own. */
export const profilesRouter = router({
  getMine: expertProcedure.query(({ ctx }) => readMyTerms(ctx, ctx.user.id)),

  /** The same list for everyone. */
  listTerms: expertProcedure.query(() => termOptions),

  addTerm: termProcedure
    .input(z.strictObject({ ...changeInput, shown: z.enum(['none', 'removed', 'unknown']) }))
    .mutation(({ ctx, input }) => changeTerm(ctx, ctx.user.id, { ...input, decision: 'add' })),

  removeTerm: termProcedure
    .input(z.strictObject(changeInput))
    .mutation(({ ctx, input }) => changeTerm(ctx, ctx.user.id, { ...input, decision: 'remove' })),

  getForOps: opsProcedure
    .input(z.strictObject({ expertId: z.uuid() }))
    .query(({ ctx, input }) => readSharedTerms(ctx, input.expertId)),
});
