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
