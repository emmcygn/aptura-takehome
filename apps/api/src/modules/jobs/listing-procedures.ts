import { z } from 'zod';
import { expertProcedure } from '../../trpc.js';
import { getJob, listJobs, listJobsInput } from './listings.js';
import { eligibleJobs } from './eligible.js';

/** Job procedures for experts. */
export const listingProcedures = {
  eligible: expertProcedure.query(({ ctx }) => eligibleJobs(ctx.db, ctx.user.id)),
  list: expertProcedure
    .input(listJobsInput)
    .query(({ ctx, input }) => listJobs(ctx.db, ctx.user.id, input)),

  get: expertProcedure
    .input(z.strictObject({ jobId: z.uuid() }))
    .query(({ ctx, input }) => getJob(ctx.db, ctx.user.id, input.jobId)),
};
