import { QUALITY_TIERS } from '@aptura/db';
import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit } from '../../core/rate-limit.js';
import { opsProcedure, router } from '../../trpc.js';
import { AppError } from '../../core/errors/app-error.js';
import { claudeAssessorStatus, claudeGraderFor, FakeAssessor } from './assessor.js';
import {
  CLAUDE_EVAL_MAX_SAMPLES,
  claudeEvalPlan,
  gradeEvalSampleWithClaude,
  runEvalSuite,
} from './eval.js';
import { BREACH_REASONS } from './events.js';
import { CLAUDE_ASSESSOR_MODEL } from './rubric-assessor.js';
import {
  calibrateAnchor,
  createRubric,
  listRubrics,
  newRubricVersion,
  readRubric,
  rubricContentSchema,
  saveRubricVersion,
  scoreRubricSample,
} from './rubrics.js';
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
/** Claude calls per person: three full eval runs, or a mix with calibration, an hour. */
const CLAUDE_LIMIT = {
  name: 'quality.claude',
  limit: 3 * CLAUDE_EVAL_MAX_SAMPLES,
  windowSeconds: 60 * 60,
};
const assessorChoice = z.enum(['fake', 'claude']);
const rubricName = z.string().trim().min(3).max(80);
const fake = new FakeAssessor();

/**
 * Expert quality and re-staffing. Ops only: experts never see a tier, a
 * score, a review note or the AI assessor's grades.
 */
export const qualityRouter = router({
  roster: opsProcedure
    .input(
      z.strictObject({ projectId: z.uuid().optional(), tier: tier.optional(), ...pageFields(50) }),
    )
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
        /** Required when this review newly marks a breach (compliance C5). */
        breach: z
          .strictObject({
            reason: z.enum(BREACH_REASONS),
            note: z.string().trim().min(10).max(2000),
            evidenceUrl: z
              .url({ protocol: /^https?$/ })
              .max(500)
              .optional(),
          })
          .optional(),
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

  /**
   * The AI judge against made-up human-scored samples, graded by the fake:
   * instant and free. Loading the page never calls Claude.
   */
  evalSuite: opsProcedure.query(() => runEvalSuite(fake)),

  /** Whether "Run with Claude" works here, which samples it grades and what it costs. */
  claudeEval: opsProcedure.query(({ ctx }) => ({
    ...claudeAssessorStatus(ctx.env),
    model: CLAUDE_ASSESSOR_MODEL,
    maxSamples: CLAUDE_EVAL_MAX_SAMPLES,
    ...claudeEvalPlan(),
  })),

  /** Grades one made-up sample with Claude. The page calls it once per sample. */
  claudeEvalSample: opsProcedure
    .input(z.strictObject({ sampleId: z.string().regex(/^[a-z0-9_]{1,40}$/) }))
    .mutation(async ({ ctx, input }) => {
      const grader = claudeGraderFor(ctx.env);
      if (grader === null) throw claudeOff();
      await consumeRateLimit(ctx, CLAUDE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      const row = await gradeEvalSampleWithClaude(grader, input.sampleId);
      if (row === null) {
        throw new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: 'No such sample.' });
      }
      return row;
    }),

  /* ---- Rubric editor -------------------------------------------------- */

  rubrics: opsProcedure.query(({ ctx }) => listRubrics(ctx)),

  rubric: opsProcedure
    .input(z.strictObject({ rubricId: z.uuid() }))
    .query(({ ctx, input }) => readRubric(ctx, input.rubricId.toLowerCase())),

  createRubric: opsProcedure
    .input(
      z.union([
        z.strictObject({
          name: rubricName,
          projectId: z.uuid(),
          fromVersionId: z.uuid().optional(),
        }),
        z.strictObject({
          name: rubricName,
          taskType: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/),
          fromVersionId: z.uuid().optional(),
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return createRubric(ctx, ctx.user.id, {
        name: input.name,
        fromVersionId: input.fromVersionId?.toLowerCase(),
        ...('projectId' in input
          ? { projectId: input.projectId.toLowerCase() }
          : { taskType: input.taskType }),
      });
    }),

  saveRubricVersion: opsProcedure
    .input(z.strictObject({ versionId: z.uuid(), content: rubricContentSchema }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return saveRubricVersion(ctx, ctx.user.id, {
        versionId: input.versionId.toLowerCase(),
        content: input.content,
      });
    }),

  newRubricVersion: opsProcedure
    .input(z.strictObject({ fromVersionId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      checkRequestDeadline(ctx.deadline);
      return newRubricVersion(ctx, ctx.user.id, {
        fromVersionId: input.fromVersionId.toLowerCase(),
      });
    }),

  /** Grades one anchor and shows where the assessor disagrees with its levels. */
  calibrateAnchor: opsProcedure
    .input(
      z.strictObject({
        versionId: z.uuid(),
        anchorKey: z.string().max(40),
        assessor: assessorChoice,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.assessor === 'claude') {
        if (claudeGraderFor(ctx.env) === null) throw claudeOff();
        await consumeRateLimit(ctx, CLAUDE_LIMIT, [ctx.user.id.toLowerCase()]);
      }
      checkRequestDeadline(ctx.deadline);
      return calibrateAnchor(ctx, { ...input, versionId: input.versionId.toLowerCase() });
    }),

  /** Scores one piece of work with a rubric version. The first score locks the version. */
  scoreRubricSample: opsProcedure
    .input(
      z.strictObject({
        versionId: z.uuid(),
        label: z.string().trim().min(1).max(80),
        text: z.string().trim().min(1).max(20_000),
        assessor: assessorChoice,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, WRITE_LIMIT, [ctx.user.id.toLowerCase()]);
      if (input.assessor === 'claude') {
        if (claudeGraderFor(ctx.env) === null) throw claudeOff();
        await consumeRateLimit(ctx, CLAUDE_LIMIT, [ctx.user.id.toLowerCase()]);
      }
      checkRequestDeadline(ctx.deadline);
      return scoreRubricSample(ctx, ctx.user.id, {
        ...input,
        versionId: input.versionId.toLowerCase(),
      });
    }),
});

function claudeOff() {
  return new AppError({
    code: 'PRECONDITION_FAILED',
    reason: 'claude_off',
    message: 'Claude isn’t turned on here. Set QUALITY_ASSESSOR=claude and ANTHROPIC_API_KEY.',
  });
}
