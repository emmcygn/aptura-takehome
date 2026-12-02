import type { ConstraintErrors } from '../../core/errors/constraint-errors.js';

/** API errors for this module's own database constraints, by constraint name. */
export const constraintErrors: ConstraintErrors = {
  expert_invoices_work_unique: {
    code: 'CONFLICT',
    reason: 'already_invoiced',
    message: 'This work has already been invoiced.',
  },
  payouts_invoice_unique: {
    code: 'CONFLICT',
    reason: 'already_paying',
    message: 'This invoice already has a payout.',
  },
};
