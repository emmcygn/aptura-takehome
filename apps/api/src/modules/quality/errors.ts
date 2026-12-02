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
  quality_rubric_versions_locked: {
    code: 'CONFLICT',
    reason: 'rubric_locked',
    message: 'This version has scored work, so it can’t change. Make a new version instead.',
  },
  quality_rubrics_name_unique: {
    code: 'CONFLICT',
    reason: 'rubric_name_taken',
    message: 'A rubric already has that name.',
  },
};
