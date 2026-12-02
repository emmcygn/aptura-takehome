import { z } from 'zod';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { requirementsSchema } from '../../talent/requirements.js';
import { termOptions } from '../../talent/term-options.js';
import { opsProcedure, router } from '../../trpc.js';
import { listProjects } from './projects.js';
import { listMatches, readRules, saveRules } from './service.js';

const projectId = z.uuid();

/** For each person, on each project. */
const SAVE_RULES_LIMIT = { name: 'matching.save_rules', limit: 30, windowSeconds: 15 * 60 };

/** Strand 2: ranking experts for a project. Ops only: experts never see a score. */
export const matchingRouter = router({
  rank: opsProcedure
    .input(z.strictObject({ projectId, limit: z.int().min(1).max(50).optional() }))
    .query(({ ctx, input }) => ctx.seams.matching.rank(input)),

  list: opsProcedure
    .input(
      z.strictObject({
        projectId,
        group: z.enum(['ranked', 'needs_checking', 'excluded']),
        /** Also consider people whose application has not finished onboarding. */
        includePipeline: z.boolean(),
        /** Search filter: also show experts who said "not available right now". */
        includeUnavailable: z.boolean().optional(),
        limit: z.int().min(1).max(50),
        cursor: z.string().min(1).max(2048).optional(),
      }),
    )
    .query(({ ctx, input }) => listMatches(ctx, input)),

  listProjects: opsProcedure.query(({ ctx }) => listProjects(ctx)),

  /** The skills and fields a rule can use. */
  listTerms: opsProcedure.query(() => termOptions),

  getRules: opsProcedure
    .input(z.strictObject({ projectId }))
    .query(({ ctx, input }) => readRules(ctx, input.projectId)),

  saveRules: opsProcedure
    .input(
      z.strictObject({
        projectId,
        expectedRevision: z.int().nonnegative(),
        items: requirementsSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, SAVE_RULES_LIMIT, [
        ctx.user.id,
        // The database ignores case in an ID, so the limit must too.
        input.projectId.toLowerCase(),
      ]);
      checkRequestDeadline(ctx.deadline);
      return saveRules(ctx, ctx.user.id, input);
    }),

  checkStaffing: opsProcedure
    .input(z.strictObject({ projectId, expertIds: z.array(z.uuid()).min(1).max(50) }))
    .query(({ ctx, input }) => ctx.seams.staffing.check({ ...input, actorId: ctx.user.id })),
});
