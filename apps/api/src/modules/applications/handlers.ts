import { applicationSteps } from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { readEvent } from '../../core/events/read-event.js';
import { defineHandlers } from '../../core/jobs/handler.js';

/** One handler for every job in `jobs.ts`. Runs in the worker: no HTTP or tRPC imports. */
export const handlers = defineHandlers({
  /**
   * STUB(strand-1): saves the step's result. The real step engine also unlocks
   * the next step, saves `expert_step_results` and moves the application on.
   */
  'step.completed': async ({ eventId }, ctx) => {
    await ctx.applyOnce('application_step.settle', async (tx) => {
      const { subjectId, payload } = await readEvent(tx, eventId, 'step.completed');
      await tx
        .update(applicationSteps)
        .set({
          status: payload.passed ? 'passed' : 'failed',
          score: payload.score,
          completedAt: sql`now()`,
        })
        .where(
          and(
            eq(applicationSteps.id, subjectId),
            eq(applicationSteps.applicationId, payload.applicationId),
            inArray(applicationSteps.status, ['available', 'in_progress']),
          ),
        );
    });
  },
});
