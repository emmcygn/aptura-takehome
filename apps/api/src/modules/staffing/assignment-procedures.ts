import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { expertProcedure, opsProcedure } from '../../trpc.js';
import { assignExpert } from './assignment-action.js';
import {
  readAssignments,
  readMyAssignments,
  readPreview,
  readReadyExperts,
} from './assignment-reads.js';
import {
  assignInputSchema,
  assignmentsInputSchema,
  myAssignmentsInputSchema,
  previewInputSchema,
  readyExpertsInputSchema,
} from './assignment-schemas.js';

const ASSIGN_LIMIT: RateLimit = {
  name: 'staffing.assign',
  limit: 300,
  windowSeconds: 15 * 60,
};

/** Candidates and assignments. */
export const assignmentProcedures = {
  /** Experts with a ready application here. They may still not be assignable. */
  readyExperts: opsProcedure
    .input(readyExpertsInputSchema)
    .query(({ ctx, input }) => readReadyExperts(ctx.db, ctx.user.id, input)),

  assignments: opsProcedure
    .input(assignmentsInputSchema)
    .query(({ ctx, input }) => readAssignments(ctx.db, ctx.user.id, input)),

  preview: opsProcedure
    .input(previewInputSchema)
    .query(({ ctx, input }) => readPreview(ctx.db, ctx.user.id, input)),

  /** Refusals are normal replies. Send `expected` exactly as `preview` gave it. */
  assign: opsProcedure.input(assignInputSchema).mutation(async ({ ctx, input }) => {
    await consumeRateLimit(ctx, ASSIGN_LIMIT, [ctx.user.id]);
    checkRequestDeadline(ctx.deadline);
    return assignExpert(
      ctx.db,
      ctx.seams.applicationLifecycle,
      { ...input, actorId: ctx.user.id },
      ctx.deadline,
    );
  }),

  /** The signed-in expert's own active assignments. */
  myAssignments: expertProcedure
    .input(myAssignmentsInputSchema)
    .query(({ ctx, input }) => readMyAssignments(ctx.db, ctx.user.id, input)),
};
