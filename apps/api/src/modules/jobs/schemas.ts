import { JOB_STATUSES } from '@aptura/db/enums';
import { z } from 'zod';
import { editedJobPaySchema, jobPaySchema } from './pay.js';

const ESTIMATE = z.number().int().min(1).max(240);

/** Trimmed, lower-case and unique, as the database requires. At most 30. */
const tags = z
  .array(z.string().trim().toLowerCase().min(1).max(50))
  .max(60)
  .transform((values) => [...new Set(values)])
  .refine((values) => values.length <= 30, 'Use at most 30.');

const requirement = z.string().trim().min(1).max(300);

/** Minutes the expert is told each fixed step takes. Quiz time comes from the quiz. */
export const estimatesSchema = z.strictObject({
  cv: ESTIMATE,
  details: ESTIMATE,
  identity: ESTIMATE,
  contract: ESTIMATE,
});

/** Everything the editor saves. The server builds the steps from the quizzes and estimates. */
export const jobInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(10_000),
  projectId: z.uuid(),
  requirements: z.array(requirement).max(20),
  skills: tags,
  domains: tags,
  pay: jobPaySchema.nullable(),
  assessmentIds: z
    .array(z.uuid())
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, 'Each quiz can be chosen once.'),
  estimates: estimatesSchema,
});
export type JobInput = z.output<typeof jobInputSchema>;

/**
 * An edit can also keep what an older job already has: no project, or pay that is
 * only a minimum. `updateJob` checks against the saved job that neither is new.
 */
export const jobUpdateInputSchema = jobInputSchema.extend({
  projectId: z.uuid().nullable(),
  pay: editedJobPaySchema.nullable(),
});
export type JobUpdateInput = z.output<typeof jobUpdateInputSchema>;

const revision = z.number().int().min(1).max(2_147_483_647);

export const listInputSchema = z.strictObject({
  status: z.enum(JOB_STATUSES).optional(),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const getInputSchema = z.strictObject({ jobId: z.uuid() });
export const updateInputSchema = z.strictObject({
  jobId: z.uuid(),
  revision,
  input: jobUpdateInputSchema,
});
export const publishInputSchema = z.strictObject({ jobId: z.uuid(), revision });
export const closeInputSchema = z.strictObject({ jobId: z.uuid() });
