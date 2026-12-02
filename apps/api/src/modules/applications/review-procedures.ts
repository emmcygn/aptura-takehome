import { APPLICATION_STATUSES } from '@aptura/db/enums';
import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { opsProcedure } from '../../trpc.js';
import { listApplicants, passApplication, readApplicationReview } from './review.js';

const reviewInput = z.strictObject({ applicationId: z.uuid() });

/**
 * Application procedures for ops. The first demo can only pass an application.
 * Waiving, declining, reopening and acknowledging result changes have no
 * procedure, and `pass` takes nothing but the application.
 */
export const reviewProcedures = {
  opsList: opsProcedure
    .input(
      z.strictObject({
        jobId: z.uuid().optional(),
        status: z.enum(APPLICATION_STATUSES).optional(),
        ...pageFields(50),
      }),
    )
    .query(({ ctx, input }) => listApplicants(ctx.db, input)),
  opsGet: opsProcedure
    .input(reviewInput)
    .query(({ ctx, input }) => readApplicationReview(ctx, input.applicationId)),
  pass: opsProcedure
    .input(reviewInput)
    .mutation(({ ctx, input }) => passApplication(ctx, ctx.user.id, input.applicationId)),
};
