import type { AppErrorCode } from './app-error.js';

export interface ConstraintError {
  code: AppErrorCode;
  /** Stable identifier for front-ends to branch on. */
  reason: string;
  /** Shown to people. */
  message: string;
}

/** What breaking each database constraint means to a caller, by constraint name. */
export type ConstraintErrors = Readonly<Record<string, ConstraintError>>;

const conflict = (reason: string, message: string): ConstraintError => ({
  code: 'CONFLICT',
  reason,
  message,
});

const blocked = (reason: string, message: string): ConstraintError => ({
  code: 'PRECONDITION_FAILED',
  reason,
  message,
});

/** The foundation's tables. Modules describe their own in their `errors.ts`. */
export const coreConstraintErrors: ConstraintErrors = {
  users_email_unique: conflict('email_taken', 'An account with this email already exists.'),
  applications_expert_job_unique: conflict(
    'already_applied',
    'You have already applied to this job.',
  ),
  assessment_attempts_one_open_idx: conflict(
    'attempt_already_open',
    'An attempt at this assessment is already in progress.',
  ),
  offers_one_live_per_application_idx: conflict(
    'offer_already_live',
    'This application already has an open offer.',
  ),
  contracts_one_open_idx: conflict(
    'contract_already_open',
    'A contract has already been sent for this.',
  ),
  project_assignments_one_active_idx: conflict(
    'already_assigned',
    'This expert is already on the project.',
  ),
  assessment_attempts_max_attempts: blocked(
    'no_attempts_left',
    'There are no attempts left for this assessment.',
  ),
  assessment_attempts_published_version: blocked(
    'assessment_not_published',
    'This assessment has not been published yet.',
  ),
  contracts_published_template_version: blocked(
    'template_not_published',
    'This contract template has not been published yet.',
  ),
};
