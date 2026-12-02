import { defineHandlers } from '../../core/jobs/handler.js';
import { projectOfAssignment, recomputeReviews } from './review.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  /** Repeat-safe: recomputing from the same samples gives the same reviews. */
  'quality.recompute_review': async ({ assignmentId }, ctx) => {
    await ctx.applyOnce('quality.recompute', async (tx) => {
      const projectId = await projectOfAssignment(tx, assignmentId);
      if (projectId !== null) await recomputeReviews(tx, projectId, 'all', new Date());
    });
  },
});
