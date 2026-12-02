/**
 * Every closed value list in the data model. Each tuple feeds both a database
 * CHECK constraint and a TypeScript union, so the two cannot drift.
 */

export const USER_ROLES = ['expert', 'ops'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const APPLICATION_STATUSES = [
  'draft',
  'submitted',
  'in_assessment',
  'passed',
  'declined',
  'offered',
  'onboarding',
  'ready',
  'staffed',
  'withdrawn',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const STEP_KINDS = [
  'cv',
  'details',
  'assessment',
  'identity',
  'contract',
  'project_test',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const ASSESSMENT_KINDS = ['quiz', 'written', 'video_interview'] as const;
export type AssessmentKind = (typeof ASSESSMENT_KINDS)[number];

export const USER_STATUSES = ['active', 'suspended', 'deactivated'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const POOL_STATUSES = ['active', 'paused', 'blocked'] as const;
export type PoolStatus = (typeof POOL_STATUSES)[number];

export const FILE_KINDS = ['cv', 'video', 'document', 'identity_document', 'contract'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const PROJECT_STATUSES = ['draft', 'active', 'paused', 'completed', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const JOB_STATUSES = ['draft', 'published', 'closed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Same values as the domain's `StepState`. */
export const APPLICATION_STEP_STATES = [
  'locked',
  'available',
  'in_progress',
  'passed',
  'failed',
  'waived',
] as const;
export type ApplicationStepState = (typeof APPLICATION_STEP_STATES)[number];

export const STEP_RESULT_STATUSES = ['passed', 'failed'] as const;
export type StepResultStatus = (typeof STEP_RESULT_STATUSES)[number];

export const ASSESSMENT_STATUSES = ['draft', 'active', 'archived'] as const;
export type AssessmentStatus = (typeof ASSESSMENT_STATUSES)[number];

export const ATTEMPT_STATUSES = [
  'in_progress',
  'submitted',
  'graded',
  'expired',
  'voided',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const OFFER_STATUSES = [
  'draft',
  'sent',
  'accepted',
  'declined',
  'expired',
  'withdrawn',
] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export const RATE_UNITS = ['hour', 'day', 'task', 'case', 'fixed'] as const;
export type RateUnit = (typeof RATE_UNITS)[number];

export const JOB_RATE_UNITS = ['hour', 'task', 'case'] as const satisfies readonly RateUnit[];
export type JobRateUnit = (typeof JOB_RATE_UNITS)[number];

export const CONTRACT_STATUSES = ['draft', 'sent', 'signed', 'declined', 'voided'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export const IDENTITY_VERIFICATION_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
] as const;
export type IdentityVerificationStatus = (typeof IDENTITY_VERIFICATION_STATUSES)[number];

export const ASSIGNMENT_STATUSES = ['active', 'completed', 'removed'] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

export const REMOVAL_REASONS = [
  'performance',
  'availability',
  'project_ended',
  'expert_request',
  'integrity',
  'other',
] as const;
export type RemovalReason = (typeof REMOVAL_REASONS)[number];

/** Who caused an event. `system` means no user: a worker, a webhook, a timer. */
export const EVENT_ACTOR_ROLES = [...USER_ROLES, 'system'] as const;
export type EventActorRole = (typeof EVENT_ACTOR_ROLES)[number];

export const NOTIFICATION_CHANNELS = ['in_app', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_STATUSES = ['pending', 'sent', 'failed'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export const INTEGRITY_SEVERITIES = ['low', 'medium', 'high'] as const;
export type IntegritySeverity = (typeof INTEGRITY_SEVERITIES)[number];

export const INTEGRITY_SIGNAL_STATUSES = ['open', 'confirmed', 'dismissed'] as const;
export type IntegritySignalStatus = (typeof INTEGRITY_SIGNAL_STATUSES)[number];

/** A decision ops makes on an application under review. */
export const APPLICATION_DECISIONS = ['pass', 'decline'] as const;
export type ApplicationDecision = (typeof APPLICATION_DECISIONS)[number];

export const PROJECT_INVITATION_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'expired',
  'withdrawn',
] as const;
export type ProjectInvitationStatus = (typeof PROJECT_INVITATION_STATUSES)[number];

export const PROJECT_CONSENT_STATUSES = [
  'active',
  'expired',
  'withdrawn',
  'cancelled',
  'used',
] as const;
export type ProjectConsentStatus = (typeof PROJECT_CONSENT_STATUSES)[number];

export const PROVIDER_OPERATION_KINDS = ['identity', 'contract'] as const;
export type ProviderOperationKind = (typeof PROVIDER_OPERATION_KINDS)[number];

/** `creating`, `open` and `waiting` are live. The rest are final. */
export const PROVIDER_OPERATION_STATES = [
  'creating',
  'open',
  'waiting',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type ProviderOperationState = (typeof PROVIDER_OPERATION_STATES)[number];
