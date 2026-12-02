import type { ConstraintErrors } from '../../core/errors/constraint-errors.js';

/** API errors for this module's own database constraints, by constraint name. */
export const constraintErrors: ConstraintErrors = {
  assignment_quality_reviews_compliance_check: {
    code: 'CONFLICT',
    reason: 'compliance_breach',
    message: 'This assignment has a compliance breach, so it can only be do not re-staff.',
  },
  assignment_quality_reviews_override_reason_check: {
    code: 'BAD_REQUEST',
    reason: 'invalid_input',
    message: 'Give a reason of 10 to 1,000 characters.',
  },
};
