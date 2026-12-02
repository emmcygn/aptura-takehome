import { z } from 'zod';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { expertProcedure, router } from '../../trpc.js';
import { readMyDetails, saveDetails } from './details.js';
import { detailsInputSchema } from '../../core/expert-details.js';

const ATTACH_LIMIT = { name: 'experts.attach_cv', limit: 60, windowSeconds: 15 * 60 };

export const expertsRouter = router({
  attachCv: expertProcedure
    .input(z.strictObject({ fileId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, ATTACH_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return ctx.seams.cv.attachCv(ctx.db, { expertId: ctx.user.id, fileId: input.fileId });
    }),

  /** The signed-in expert's saved details and CV state. */
  myDetails: expertProcedure.query(({ ctx }) => readMyDetails(ctx.db, ctx.user.id)),

  /** Replaces the whole details form. Blank optional fields are sent as null. */
  saveMyDetails: expertProcedure
    .input(detailsInputSchema)
    .mutation(({ ctx, input }) => saveDetails(ctx, ctx.user.id, input)),
});
