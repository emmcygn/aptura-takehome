import { PROJECT_STATUSES, RATE_UNITS } from '@aptura/db/enums';
import { z } from 'zod';
import { pageFields } from '../../core/paging.js';
import { canonicalTag, isKnownTerm, normalizeTag } from '../../talent/taxonomy/index.js';

/** Skills and fields come from the taxonomy only, saved in their standard form, each once. */
const terms = (kind: 'skill' | 'domain') =>
  z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(80)
        .refine((value) => isKnownTerm(value, kind), 'Pick from the list.')
        .transform((value) => normalizeTag(canonicalTag(value, kind))),
    )
    .max(30)
    .transform((values) => [...new Set(values)]);

const day = z.iso.date();

/** What the New and Edit forms save. The ends of a project stay in order. */
export const projectInputSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160),
    clientName: z.string().trim().min(1).max(160),
    description: z.string().trim().max(4000).nullable(),
    requiredSkills: terms('skill'),
    requiredDomains: terms('domain'),
    headcountTarget: z.number().int().min(1).max(1000).nullable(),
    targetPassRatePct: z.number().int().min(1).max(100).nullable().optional(),
    startsOn: day.nullable(),
    endsOn: day.nullable(),
  })
  .refine(({ startsOn, endsOn }) => startsOn === null || endsOn === null || endsOn >= startsOn, {
    path: ['endsOn'],
    message: 'The end date cannot be before the start date.',
  });
export type ProjectInput = z.output<typeof projectInputSchema>;

export const createProjectSchema = z.strictObject({
  input: projectInputSchema,
  /** A new project starts as a draft, or goes live straight away. */
  status: z.enum(['draft', 'active']),
});

export const updateProjectSchema = z.strictObject({
  projectId: z.uuid(),
  input: projectInputSchema,
});

export const setStatusSchema = z.strictObject({
  projectId: z.uuid(),
  status: z.enum(PROJECT_STATUSES),
});

export const projectIdSchema = z.strictObject({ projectId: z.uuid() });

/** The pay an invitation promises. Fixed once sent. */
export const invitePaySchema = z.strictObject({
  rateMinor: z.number().int().min(0).max(2_147_483_647),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rateUnit: z.enum(RATE_UNITS),
  hoursPerWeek: z.number().int().min(1).max(168).nullable().default(null),
  startsOn: day.nullable().default(null),
});

export const inviteSchema = z.strictObject({
  projectId: z.uuid(),
  expertIds: z.array(z.uuid()).min(1).max(20),
  pay: invitePaySchema,
  message: z.string().trim().min(1).max(500).nullable().default(null),
  /** One per click on Send. The same key never sends twice. */
  idempotencyKey: z.uuid(),
});

export const respondSchema = z.strictObject({
  invitationId: z.uuid(),
  response: z.enum(['accept', 'decline']),
});

export const reactivationQuerySchema = z.strictObject({
  /** Not active for at least this many days. */
  inactiveDays: z.number().int().min(1).max(3650).default(30),
  projectId: z.uuid().optional(),
  /** Bring back from: only people who finished work on one of these projects. */
  fromProjectIds: z.array(z.uuid()).max(50).optional(),
  /** Matches skills, fields (domains), name, or the names of their past projects. */
  keyword: z.string().trim().max(100).optional(),
  /** Only people with an approved identity check that has not expired. */
  identityVerified: z.boolean().optional(),
  cursor: pageFields(50).cursor,
  limit: pageFields(50).limit,
});

export const reactivateSchema = z.strictObject({
  projectId: z.uuid(),
  expertIds: z.array(z.uuid()).min(1).max(20),
  pay: invitePaySchema,
  inactiveDays: z.number().int().min(1).max(3650).default(30),
  idempotencyKey: z.uuid(),
});
