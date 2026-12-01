import { z } from 'zod';
import { opsProcedure, router, signedInProcedure } from '../../trpc.js';
import {
  confirmUpload,
  createViewUrl,
  requestUpload,
  UPLOAD_PURPOSES,
  viewApplicationCv,
  viewContractPdf,
  viewCvOriginal,
} from './service.js';

const fileInput = z.strictObject({ fileId: z.uuid() });

export const filesRouter = router({
  /** Step 1. Then PUT the file to `url` with `headers`, and call `confirmUpload`. */
  requestUpload: signedInProcedure
    .input(
      z.strictObject({
        purpose: z.enum(UPLOAD_PURPOSES),
        contentType: z.string().min(1).max(200),
        /** The exact size of the file. The link only accepts this size. */
        bytes: z.int().positive(),
      }),
    )
    .mutation(({ ctx, input }) => requestUpload(ctx, ctx.user, input)),

  /** Step 3. Own files only. Safe to repeat. */
  confirmUpload: signedInProcedure.input(fileInput).mutation(async ({ ctx, input }) => {
    await confirmUpload(ctx, ctx.user, input.fileId);
    return { fileId: input.fileId };
  }),

  /** A mutation, because it records every authorized file view. Do not cache the link. */
  createViewUrl: signedInProcedure
    .input(fileInput)
    .mutation(({ ctx, input }) =>
      createViewUrl(
        ctx,
        ctx.user,
        input.fileId,
        ctx.user.role === 'expert' ? 'self_service' : 'document_review',
      ),
    ),

  viewCvOriginal: signedInProcedure
    .input(fileInput)
    .mutation(({ ctx, input }) => viewCvOriginal(ctx, ctx.user, input.fileId)),

  viewApplicationCv: opsProcedure
    .input(z.strictObject({ applicationId: z.uuid() }))
    .mutation(({ ctx, input }) => viewApplicationCv(ctx, ctx.user, input.applicationId)),

  viewContractPdf: signedInProcedure
    .input(z.strictObject({ contractId: z.uuid() }))
    .mutation(({ ctx, input }) => viewContractPdf(ctx, ctx.user, input.contractId)),
});
