import { z } from 'zod';
import { opsProcedure, router } from '../../trpc.js';

/** Strand 2: ranking experts for a project. */
export const matchingRouter = router({
  rank: opsProcedure
    .input(z.strictObject({ projectId: z.uuid(), limit: z.int().min(1).max(100).optional() }))
    .query(({ ctx, input }) => ctx.seams.matching.rank(input)),
});
