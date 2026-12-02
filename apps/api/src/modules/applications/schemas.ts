import { z } from 'zod';
import { detailsInputSchema } from '../../core/expert-details.js';

/** Microseconds, exactly as the database saved them. A `Date` would lose some. */
const exactTime = z.iso
  .datetime({ precision: 6 })
  .refine((value) => !value.startsWith('0000'), 'Invalid time');

export const startInput = z.strictObject({ jobId: z.uuid() });
export const quickApplyInput = z.strictObject({
  jobId: z.uuid(),
  revision: z.int().min(1).max(2_147_483_647),
});
export const applicationInput = z.strictObject({ applicationId: z.uuid() });
export const stepLinkInput = z.strictObject({ applicationStepId: z.uuid() });

export const submitInput = z.strictObject({
  applicationId: z.uuid(),
  /** The listing revision the expert saw. */
  revision: z.int().min(1).max(2_147_483_647),
  /**
   * The CV and details the page showed. Submit refuses if either has changed.
   * These use the same rules as saving, and are never saved, logged or returned.
   */
  cvFileId: z.uuid(),
  details: detailsInputSchema,
});

export const mineInput = z.strictObject({
  cursor: z.strictObject({ createdAt: exactTime, id: z.uuid() }).optional(),
  limit: z.int().min(1).max(50).default(20),
});
