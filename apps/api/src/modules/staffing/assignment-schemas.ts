import { PROJECT_STATUSES, RATE_UNITS, REMOVAL_REASONS } from '@aptura/db/enums';
import { formatPay } from '@aptura/domain';
import { z } from 'zod';
import type {
  AgreedTerms,
  AssignExpectation,
  StaffingBlocker,
  StaffingOutcome,
  StaffingRefusal,
} from '../../contracts/staffing.js';

export const ASSIGNMENT_PAGE_SIZE = 25;

export const idSchema = z.uuid().toLowerCase();

/**
 * A time as `assessmentTimestampText` writes it: fixed-width UTC text, to the
 * microsecond. Two of these sort correctly as text. There is no year 0.
 */
export const exactTimeSchema = z.iso
  .datetime({ precision: 6 })
  .refine((time) => !time.startsWith('0000'));

function isValidPay(terms: AgreedTerms): boolean {
  try {
    formatPay(terms);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** A copy of the live service's rules, so changing these can't change that service. */
export const agreedTermsSchema = z
  .strictObject({
    rateMinor: z.int32().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    rateUnit: z.enum(RATE_UNITS),
    hoursPerWeek: z.int().min(1).max(168).nullable(),
    startsOn: z.iso.date().nullable(),
  })
  .refine(isValidPay) satisfies z.ZodType<AgreedTerms>;

export const expectationSchema = z.strictObject({
  applicationId: idSchema,
  consentId: idSchema,
  terms: agreedTermsSchema,
}) satisfies z.ZodType<AssignExpectation>;

/** Every `not_eligible` reason that checks 3-13 can give. */
export const ASSIGNMENT_REFUSAL_REASONS = [
  'account_inactive',
  'pool_paused',
  'pool_blocked',
  'project_not_active',
  'no_ready_application',
  'selection_changed',
  'terms_unavailable',
  'result_updating',
  'hours_unavailable',
  'terms_changed',
  'project_full',
] as const satisfies readonly StaffingBlocker[];

/** The part of `StaffingRefusal` that checks 3-13 can give. */
export type AssignmentRefusal =
  | Extract<StaffingRefusal, { status: 'needs_consent' | 'needs_renewal' | 'needs_test' }>
  | { status: 'not_eligible'; reason: (typeof ASSIGNMENT_REFUSAL_REASONS)[number] };

const needsConsent = z.strictObject({ status: z.literal('needs_consent') });
const needsRenewal = z.strictObject({
  status: z.literal('needs_renewal'),
  steps: z.union([
    z.tuple([z.literal('identity')]),
    z.tuple([z.literal('contract')]),
    z.tuple([z.literal('identity'), z.literal('contract')]),
  ]),
});
const needsTest = z.strictObject({
  status: z.literal('needs_test'),
  assessmentIds: z
    .array(idSchema)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length),
});
const notEligible = z.strictObject({
  status: z.literal('not_eligible'),
  reason: z.enum(ASSIGNMENT_REFUSAL_REASONS),
});

export const assignmentRefusalSchema = z.discriminatedUnion('status', [
  needsConsent,
  needsRenewal,
  needsTest,
  notEligible,
]) satisfies z.ZodType<AssignmentRefusal>;

const replyTo = { expertId: idSchema };

export const assignReplySchema = z.discriminatedUnion('status', [
  z.strictObject({ ...replyTo, status: z.literal('assigned'), assignmentId: idSchema }),
  z.strictObject({ ...replyTo, status: z.literal('already_assigned'), assignmentId: idSchema }),
  needsConsent.extend(replyTo),
  needsRenewal.extend(replyTo),
  needsTest.extend(replyTo),
  notEligible.extend(replyTo),
]) satisfies z.ZodType<StaffingOutcome>;

export const savedAssignmentSchema = z.strictObject({
  assignmentId: idSchema,
  jobTitle: z.string().nullable(),
  terms: agreedTermsSchema.nullable(),
  assignedAt: exactTimeSchema.nullable(),
});

export const previewResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('can_assign'),
    jobTitle: z.string(),
    expected: expectationSchema,
  }),
  z.strictObject({ status: z.literal('saved'), assignment: savedAssignmentSchema }),
  needsConsent,
  needsRenewal,
  needsTest,
  notEligible,
]);

/** With no person, they were erased: only a saved assignment's ID can be shown. */
function hidesErasedDetails(reply: {
  person: object | null;
  result: z.infer<typeof previewResultSchema>;
}): boolean {
  const { person, result } = reply;
  if (person !== null) return true;
  if (result.status === 'saved') {
    const { jobTitle, terms, assignedAt } = result.assignment;
    return jobTitle === null && terms === null && assignedAt === null;
  }
  return result.status === 'not_eligible' && result.reason === 'account_inactive';
}

const projectSchema = z.strictObject({ id: idSchema, name: z.string() });

export const previewReplySchema = z
  .strictObject({
    project: projectSchema,
    person: z.strictObject({ id: idSchema, fullName: z.string() }).nullable(),
    result: previewResultSchema,
  })
  .refine(hidesErasedDetails);

const cursorSchema = z.strictObject({ assignedAt: exactTimeSchema, id: idSchema });

export const readyExpertsReplySchema = z.strictObject({
  project: projectSchema.extend({ status: z.enum(PROJECT_STATUSES) }),
  items: z
    .array(z.strictObject({ expertId: idSchema, fullName: z.string(), jobTitle: z.string() }))
    .max(ASSIGNMENT_PAGE_SIZE),
  nextCursor: idSchema.nullable(),
});

export const assignmentsReplySchema = z.strictObject({
  project: projectSchema,
  items: z
    .array(savedAssignmentSchema.extend({ expertId: idSchema, fullName: z.string() }))
    .max(ASSIGNMENT_PAGE_SIZE),
  nextCursor: cursorSchema.nullable(),
});

export const myAssignmentsReplySchema = z.strictObject({
  items: z
    .array(savedAssignmentSchema.extend({ projectName: z.string() }))
    .max(ASSIGNMENT_PAGE_SIZE),
  nextCursor: cursorSchema.nullable(),
});

const projectInput = z.strictObject({ projectId: idSchema });

export const readyExpertsInputSchema = projectInput.extend({ cursor: idSchema.optional() });
export const assignmentsInputSchema = projectInput.extend({ cursor: cursorSchema.optional() });
export const previewInputSchema = projectInput.extend({ expertId: idSchema });
export const assignInputSchema = previewInputSchema.extend({ expected: expectationSchema });
export const myAssignmentsInputSchema = z.strictObject({ cursor: cursorSchema.optional() });
export const removeAssignmentInputSchema = z.strictObject({
  assignmentId: idSchema,
  reason: z.enum(REMOVAL_REASONS),
  note: z.string().trim().min(1).max(5_000).optional(),
});

/**
 * Every field in the replies above. Pages must accept exactly these. A test
 * here compares this list with the schemas, so a page test can compare its own
 * fields with this list.
 */
export const ASSIGNMENT_FIELDS = {
  refusal: {
    needs_consent: ['status'],
    needs_renewal: ['status', 'steps'],
    needs_test: ['status', 'assessmentIds'],
    not_eligible: ['status', 'reason'],
  },
  assign: {
    assigned: ['expertId', 'status', 'assignmentId'],
    already_assigned: ['expertId', 'status', 'assignmentId'],
    needs_consent: ['status', 'expertId'],
    needs_renewal: ['status', 'steps', 'expertId'],
    needs_test: ['status', 'assessmentIds', 'expertId'],
    not_eligible: ['status', 'reason', 'expertId'],
  },
  previewResult: {
    can_assign: ['status', 'jobTitle', 'expected'],
    saved: ['status', 'assignment'],
    needs_consent: ['status'],
    needs_renewal: ['status', 'steps'],
    needs_test: ['status', 'assessmentIds'],
    not_eligible: ['status', 'reason'],
  },
  preview: {
    reply: ['project', 'person', 'result'],
    project: ['id', 'name'],
    person: ['id', 'fullName'],
  },
  expected: ['applicationId', 'consentId', 'terms'],
  terms: ['rateMinor', 'currency', 'rateUnit', 'hoursPerWeek', 'startsOn'],
  saved: ['assignmentId', 'jobTitle', 'terms', 'assignedAt'],
  cursor: ['assignedAt', 'id'],
  readyExperts: {
    reply: ['project', 'items', 'nextCursor'],
    item: ['expertId', 'fullName', 'jobTitle'],
    project: ['id', 'name', 'status'],
  },
  assignments: {
    reply: ['project', 'items', 'nextCursor'],
    item: ['assignmentId', 'jobTitle', 'terms', 'assignedAt', 'expertId', 'fullName'],
    project: ['id', 'name'],
  },
  myAssignments: {
    reply: ['items', 'nextCursor'],
    item: ['assignmentId', 'jobTitle', 'terms', 'assignedAt', 'projectName'],
  },
} as const;
