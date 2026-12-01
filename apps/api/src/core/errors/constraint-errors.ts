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

const transactionConfigurationError: ConstraintError = {
  code: 'INTERNAL_SERVER_ERROR',
  reason: 'internal_error',
  message: 'Something went wrong. Please try again.',
};

/** The foundation's tables. Modules describe their own in their `errors.ts`. */
export const coreConstraintErrors: ConstraintErrors = {
  files_signed_pdf_held: blocked('signed_pdf_held', 'A signed contract still holds this file.'),
  contracts_hold_release_immutable: conflict(
    'hold_release_locked',
    'This release cannot be changed.',
  ),
  contracts_signed_erasure_only: blocked(
    'hold_release_required',
    'Releasing the signed contract requires approval.',
  ),
  contracts_signed_frozen: conflict('record_locked', 'This signed contract cannot be changed.'),
  contracts_no_truncate: conflict('record_locked', 'Signed contracts must be retained.'),
  application_steps_identity_frozen: conflict('record_locked', 'This step cannot be reassigned.'),
  files_no_truncate: conflict('record_locked', 'File history must be retained.'),
  files_storage_key_unique: conflict(
    'file_key_conflict',
    'Request a new upload link for this file.',
  ),
  files_deleted_immutable: conflict('file_deleted', 'This file has been deleted.'),
  files_deleted_on_insert: conflict('file_deleted', 'A new file must be available.'),
  files_purge_order: blocked(
    'file_purge_not_allowed',
    'This file cannot be purged in its current state.',
  ),
  expert_profiles_cv_file_available: blocked('cv_file_unavailable', 'Choose an available CV.'),
  contracts_signed_file_available: blocked(
    'signed_pdf_unavailable',
    'Choose an available contract PDF.',
  ),
  expert_profiles_cv_file_fk: blocked(
    'file_owner_mismatch',
    'Choose an existing CV owned by the expert.',
  ),
  contracts_signed_file_fk: blocked(
    'file_owner_mismatch',
    'Choose an existing PDF owned by the signer.',
  ),
  jobs_rate_unit_check: blocked('invalid_rate_unit', 'Choose a supported rate unit.'),
  jobs_rate_unit_pair_check: blocked('invalid_rate_unit', 'Specify a unit for the rate range.'),
  offers_rate_unit_check: blocked('invalid_rate_unit', 'Choose a supported offer rate unit.'),
  users_anonymized_at_on_insert: conflict(
    'expert_erased',
    'An account must be created before it can be erased.',
  ),
  assessment_attempts_read_committed: transactionConfigurationError,
  users_erasure_read_committed: transactionConfigurationError,
  files_hold_read_committed: transactionConfigurationError,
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
