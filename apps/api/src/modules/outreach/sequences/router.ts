import { PROSPECT_STATUSES, SEQUENCE_ENROLLMENT_STATES } from '@aptura/db';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { pageFields } from '../../../core/paging.js';
import { checkRequestDeadline } from '../../../core/http/deadline.js';
import { consumeRateLimit } from '../../../core/rate-limit.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { opsProcedure, router } from '../../../trpc.js';
import { blocksSchema, BLOCK_KINDS, MERGE_VARIABLES } from './blocks.js';
import {
  advanceSequenceClock,
  catalogTemplates,
  createSequence,
  enroll,
  getBuilderTemplate,
  getSequence,
  listBuilderTemplates,
  listFilters,
  listSequences,
  markReplied,
  previewBuilderTemplate,
  queueTemplateTest,
  queueTick,
  saveBuilderTemplate,
  saveFilter,
  setSequenceStatus,
  listSequenceEnrollments,
} from './engine.js';

/*
 * Ops procedures for outreach sequences and the email template builder. Mounted
 * as `sequences` on the API router only when OUTREACH_SEQUENCES=on (router.ts):
 * with the flag off none of these exist.
 */

const id = z.uuid();
const name = z.string().trim().min(1).max(100);
const subject = z.string().trim().min(1).max(200);

const ENROLL_LIMIT = { name: 'outreach.sequence_enroll', limit: 30, windowSeconds: 15 * 60 };
const TEST_LIMIT = { name: 'outreach.template_test', limit: 10, windowSeconds: 15 * 60 };

const notFound = (what: string) =>
  new AppError({ code: 'NOT_FOUND', reason: 'not_found', message: `This ${what} is unavailable.` });

export const sequencesRouter = router({
  /** What the editor offers: block kinds and the fixed variable list. */
  builderOptions: opsProcedure.query(() => ({
    blockKinds: BLOCK_KINDS,
    variables: MERGE_VARIABLES,
  })),

  templates: opsProcedure.query(async ({ ctx }) => ({
    builder: await listBuilderTemplates(ctx.db),
    catalog: catalogTemplates(),
  })),

  template: opsProcedure.input(z.strictObject({ templateId: id })).query(async ({ ctx, input }) => {
    const template = await getBuilderTemplate(ctx.db, input.templateId);
    if (template === null) throw notFound('template');
    return template;
  }),

  /** Server-side render with sample values, for the live preview. Saves nothing. */
  preview: opsProcedure
    .input(z.strictObject({ subject, blocks: blocksSchema }))
    .query(({ input }) => previewBuilderTemplate(input)),

  /** Saves a new version. Earlier versions, and so every sent email's copy, never change. */
  saveTemplate: opsProcedure
    .input(z.strictObject({ templateId: id.optional(), name, subject, blocks: blocksSchema }))
    .mutation(({ ctx, input }) =>
      saveBuilderTemplate(ctx.db, {
        actorUserId: ctx.user.id,
        name: input.name,
        subject: input.subject,
        blocks: input.blocks,
        ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
      }),
    ),

  /** Sends one version with sample values to the redirect inbox (EMAIL_REDIRECT_TO) only. */
  testSend: opsProcedure
    .input(z.strictObject({ versionId: id }))
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, TEST_LIMIT, [ctx.user.id]);
      return queueTemplateTest(ctx.db, ctx.env, input);
    }),

  list: opsProcedure.query(({ ctx }) => listSequences(ctx.db)),

  get: opsProcedure.input(z.strictObject({ sequenceId: id })).query(async ({ ctx, input }) => {
    const sequence = await getSequence(ctx.db, input.sequenceId);
    if (sequence === null) throw notFound('sequence');
    return sequence;
  }),

  /** One page (50) of a sequence's enrolments, newest first. */
  enrollments: opsProcedure
    .input(
      z.strictObject({
        sequenceId: id,
        ...pageFields(50),
        state: z.enum(SEQUENCE_ENROLLMENT_STATES).optional(),
      }),
    )
    .query(({ ctx, input }) => listSequenceEnrollments(ctx.db, input)),

  create: opsProcedure
    .input(
      z
        .strictObject({
          name,
          projectId: id.optional(),
          maxSteps: z.int().min(1).max(10),
          quietHours: z
            .strictObject({ startHour: z.int().min(0).max(23), endHour: z.int().min(0).max(23) })
            .refine(({ startHour, endHour }) => startHour !== endHour)
            .optional(),
          steps: z
            .array(z.strictObject({ templateVersionId: id, delayDays: z.int().min(0).max(60) }))
            .min(1)
            .max(10),
        })
        .refine(({ steps, maxSteps }) => maxSteps <= steps.length, {
          message: 'maxSteps can be at most the number of steps',
        }),
    )
    .mutation(({ ctx, input }) =>
      createSequence(ctx.db, {
        actorUserId: ctx.user.id,
        name: input.name,
        maxSteps: input.maxSteps,
        steps: input.steps,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.quietHours === undefined ? {} : { quietHours: input.quietHours }),
      }),
    ),

  setStatus: opsProcedure
    .input(z.strictObject({ sequenceId: id, status: z.enum(['active', 'paused']) }))
    .mutation(({ ctx, input }) => setSequenceStatus(ctx.db, input.sequenceId, input.status)),

  enroll: opsProcedure
    .input(
      z
        .strictObject({
          sequenceId: id,
          prospectIds: z.array(id).max(200).optional(),
          filterId: id.optional(),
        })
        .refine(
          ({ prospectIds, filterId }) => (prospectIds?.length ?? 0) > 0 || filterId !== undefined,
          { message: 'Pick people or a saved filter' },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      await consumeRateLimit(ctx, ENROLL_LIMIT, [ctx.user.id]);
      checkRequestDeadline(ctx.deadline);
      return enroll(ctx.db, {
        actorUserId: ctx.user.id,
        sequenceId: input.sequenceId,
        ...(input.prospectIds === undefined ? {} : { prospectIds: input.prospectIds }),
        ...(input.filterId === undefined ? {} : { filterId: input.filterId }),
      });
    }),

  filters: opsProcedure.query(({ ctx }) => listFilters(ctx.db)),

  saveFilter: opsProcedure
    .input(
      z.strictObject({
        name,
        search: z.string().max(100).optional(),
        status: z.enum(PROSPECT_STATUSES).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      saveFilter(ctx.db, {
        actorUserId: ctx.user.id,
        name: input.name,
        ...(input.search === undefined ? {} : { search: input.search }),
        ...(input.status === undefined ? {} : { status: input.status }),
      }),
    ),

  /** Reply detection isn't built: ops logs a reply, which stops every sequence for the person. */
  markReplied: opsProcedure
    .input(z.strictObject({ enrollmentId: id }))
    .mutation(({ ctx, input }) =>
      markReplied(ctx.db, { actorUserId: ctx.user.id, enrollmentId: input.enrollmentId }),
    ),

  /** Queues one tick now instead of waiting for the worker's minute. */
  runDue: opsProcedure.mutation(async ({ ctx }) => {
    await retryableTransaction(ctx.db, (tx) => queueTick(tx));
    return { queued: true };
  }),

  /** Demo and tests only (refused in production): move one sequence's clock forward. */
  advanceClock: opsProcedure
    .input(z.strictObject({ sequenceId: id, days: z.int().min(1).max(30) }))
    .mutation(({ ctx, input }) => advanceSequenceClock(ctx.db, ctx.env, input)),
});
