import { z } from 'zod';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { expertProcedure, router } from '../../trpc.js';
import { cvContracts } from './cv-service.js';

const ATTACH_LIMIT = { name: 'experts.attach_cv', limit: 60, windowSeconds: 15 * 60 };

export const expertsRouter = router({
  attachCv: expertProcedure
    .input(z.strictObject({ fileId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, ATTACH_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return cvContracts.attachCv(ctx.db, { expertId: ctx.user.id, fileId: input.fileId });
    }),
});
