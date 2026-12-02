import { AppError } from '../../core/errors/app-error.js';
import type { ConstraintErrors } from '../../core/errors/constraint-errors.js';

/** API errors for this module's own database constraints, by constraint name. */
export const constraintErrors: ConstraintErrors = {};

/** Never says what was typed, because it could be a personal detail. */
export function unknownTerm(): AppError {
  return new AppError({
    code: 'BAD_REQUEST',
    reason: 'unknown_term',
    message: 'Choose skills and fields from the list.',
  });
}
