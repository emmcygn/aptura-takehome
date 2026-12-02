import { opsProcedure } from '../../trpc.js';
import {
  closeInputSchema,
  getInputSchema,
  jobInputSchema,
  listInputSchema,
  publishInputSchema,
  updateInputSchema,
} from './schemas.js';
import {
  closeJob,
  createJob,
  listJobs,
  publishJob,
  readJobForOps,
  readJobOptions,
  updateJob,
} from './service.js';

/** Job procedures for ops. */
export const opsJobProcedures = {
  opsList: opsProcedure.input(listInputSchema).query(({ ctx, input }) => listJobs(ctx.db, input)),
  opsOptions: opsProcedure.query(({ ctx }) => readJobOptions(ctx.db)),
  opsGet: opsProcedure
    .input(getInputSchema)
    .query(({ ctx, input }) => readJobForOps(ctx.db, input.jobId)),
  create: opsProcedure
    .input(jobInputSchema)
    .mutation(({ ctx, input }) => createJob(ctx, ctx.user.id, input)),
  update: opsProcedure
    .input(updateInputSchema)
    .mutation(({ ctx, input }) => updateJob(ctx, ctx.user.id, input)),
  publish: opsProcedure
    .input(publishInputSchema)
    .mutation(({ ctx, input }) => publishJob(ctx, ctx.user.id, input)),
  close: opsProcedure
    .input(closeInputSchema)
    .mutation(({ ctx, input }) => closeJob(ctx, ctx.user.id, input.jobId)),
};
