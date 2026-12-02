import type { ConstraintErrors } from '../../core/errors/constraint-errors.js';

/** API errors for this module's own database constraints, by constraint name. */
export const constraintErrors: ConstraintErrors = {
  outreach_enrollments_prospect_campaign_unique: {
    code: 'CONFLICT',
    reason: 'already_enrolled',
    message: 'This person is already in this campaign.',
  },
  prospect_source_records_source_key_unique: {
    code: 'CONFLICT',
    reason: 'already_imported',
    message: 'This row was already imported from this source.',
  },
};
