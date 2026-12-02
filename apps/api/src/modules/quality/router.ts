import { QUALITY_TIERS } from '@aptura/db';
import { z } from 'zod';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { opsProcedure, router } from '../../trpc.js';
import { assessorFor } from './assessor.js';
import { runEvalSuite } from './eval.js';
import {
  inviteToProject,
  listRestaff,
  listRoster,
  listTargetProjects,
  overrideTier,
  readExpertQuality,
  readReview,
  submitReview,
} from './service.js';

const tier = z.enum(QUALITY_TIERS);
const WRITE_LIMIT = { name: 'quality.write', limit: 60, windowSeconds: 15 * 60 };
const INVITE_LIMIT = { name: 'quality.invite', limit: 40, windowSeconds: 15 * 60 };

/**
 * Expert quality and re-staffing. Ops only: experts never see a tier, a
 * score, a review note or the AI assessor's grades.
 */
export const qualityRouter = router({
  roster: opsProcedure
    .input(z.strictObject({ projectId: z.uuid().optional(), tier: tier.optional() }))
    .query(({ ctx, input }) => listRoster(ctx, input)),

  review: opsProcedure
    .input(z.strictObject({ assignmentId: z.uuid() }))
    .query(({ ctx, input }) => readReview(ctx, input.assignmentId.toLowerCase())),

  submitReview: opsProcedure
    .input(
      z.strictObject({
        assignmentId: z.uuid(),
        scores: z
          .array(z.strictObject({ sampleId: z.uuid(), score: z.int().min(1).max(5) }))
          .max(200),
        complianceBreach: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return submitReview(ctx, ctx.user.id, {
        ...input,
        assignmentId: input.assignmentId.toLowerCase(),
      });
    }),

  override: opsProcedure
    .input(
      z.strictObject({
        assignmentId: z.uuid(),
        tier: tier.nullable(),
        reason: z.string().max(1000).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return overrideTier(ctx, ctx.user.id, {
        ...input,
        assignmentId: input.assignmentId.toLowerCase(),
      });
    }),

  targetProjects: opsProcedure.query(({ ctx }) => listTargetProjects(ctx)),

  restaff: opsProcedure
    .input(z.strictObject({ projectId: z.uuid() }))
    .query(({ ctx, input }) => listRestaff(ctx, input.projectId.toLowerCase())),

  invite: opsProcedure
    .input(z.strictObject({ projectId: z.uuid(), expertId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, INVITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return inviteToProject(ctx, ctx.user.id, input);
    }),

  expert: opsProcedure
    .input(z.strictObject({ expertId: z.uuid() }))
    .query(({ ctx, input }) => readExpertQuality(ctx, input.expertId.toLowerCase())),

  /** The AI judge against made-up human-scored samples. Fake by default: instant and free. */
  evalSuite: opsProcedure.query(({ ctx }) => runEvalSuite(assessorFor(ctx.env))),
});
