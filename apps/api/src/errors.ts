import { ExpertErasedError } from '@aptura/db';
import { UploadRejectedError } from '@aptura/ports';
import { TRPCError, type TRPCDefaultErrorShape } from '@trpc/server';
import { ZodError } from 'zod';
import { AppError } from './core/errors/app-error.js';
import { coreConstraintErrors, type ConstraintError } from './core/errors/constraint-errors.js';
import { databaseUnavailable, databaseConnectionCodes } from './core/errors/database-connection.js';
import { findDatabaseError } from './core/errors/describe-error.js';
import { mergeUnique } from './core/registry/merge.js';
import { currentRequestId } from './core/request-context.js';
import { constraintErrors as applications } from './modules/applications/errors.js';
import { constraintErrors as assessments } from './modules/assessments/errors.js';
import { constraintErrors as experts } from './modules/experts/errors.js';
import { constraintErrors as integrity } from './modules/integrity/errors.js';
import { constraintErrors as jobs } from './modules/jobs/errors.js';
import { constraintErrors as matching } from './modules/matching/errors.js';
import { constraintErrors as notifications } from './modules/notifications/errors.js';
import { constraintErrors as onboarding } from './modules/onboarding/errors.js';
import { constraintErrors as outreach } from './modules/outreach/errors.js';
import { constraintErrors as payouts } from './modules/payouts/errors.js';
import { constraintErrors as profiles } from './modules/profiles/errors.js';
import { constraintErrors as projects } from './modules/projects/errors.js';
import { constraintErrors as quality } from './modules/quality/errors.js';
import { constraintErrors as search } from './modules/search/errors.js';
import { constraintErrors as staffing } from './modules/staffing/errors.js';

export { rethrowDatabaseError } from './core/errors/database-connection.js';

/*
 * The one place where errors become API errors. Procedures let database errors
 * through; nothing else should catch and translate them.
 */

const byConstraint = mergeUnique<ConstraintError>('constraint error', [
  coreConstraintErrors,
  applications,
  assessments,
  experts,
  integrity,
  jobs,
  matching,
  notifications,
  onboarding,
  outreach,
  payouts,
  profiles,
  projects,
  quality,
  search,
  staffing,
]);

/** Used when the constraint itself has no entry. A check violation has none: it is our bug. */
const bySqlState: Readonly<Record<string, ConstraintError>> = {
  '23505': { code: 'CONFLICT', reason: 'already_exists', message: 'This already exists.' },
  '23503': {
    code: 'CONFLICT',
    reason: 'related_record_conflict',
    message: 'Something this depends on is missing, or something still depends on it.',
  },
  '23001': {
    code: 'CONFLICT',
    reason: 'record_locked',
    message: 'This can no longer be changed.',
  },
  '40P01': {
    code: 'CONFLICT',
    reason: 'try_again',
    message: 'Someone else changed this at the same time. Please try again.',
  },
  '40001': {
    code: 'CONFLICT',
    reason: 'try_again',
    message: 'Someone else changed this at the same time. Please try again.',
  },
};

const CONSTRAINT_STATES = new Set(['23001', '23503', '23505', '23514', '25000', '55000']);

const uploadReasons = {
  bad_key: 'upload_not_allowed',
  unknown_prefix: 'upload_not_allowed',
  content_type: 'upload_type_not_allowed',
  size: 'upload_too_large',
} as const;

const uploadMessages = {
  upload_not_allowed: 'This upload is not allowed.',
  upload_type_not_allowed: 'This type of file is not allowed.',
  upload_too_large: 'The file is empty or too large.',
} as const;

const expertErased = {
  code: 'CONFLICT',
  reason: 'expert_erased',
  message: 'This expert’s personal data has been erased.',
} as const;

/** The error to show the caller, or undefined when it is not one they should see. */
export function toAppError(error: unknown): AppError | undefined {
  if (error instanceof AppError) return error;
  if (error instanceof UploadRejectedError) {
    const reason = uploadReasons[error.reason];
    return new AppError({
      code: 'BAD_REQUEST',
      reason,
      message: uploadMessages[reason],
      cause: error,
    });
  }
  if (error instanceof ExpertErasedError) {
    return new AppError({ ...expertErased, cause: error });
  }
  const database = findDatabaseError(error);
  if (error instanceof Error) {
    const candidate: unknown = error.name === 'DrizzleQueryError' ? error.cause : error;
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string') {
      const code = candidate.code;
      const postgresDriverCode = code.endsWith('_TIMEOUT') || code.startsWith('CONNECTION_');
      if ((postgresDriverCode || candidate !== error) && databaseConnectionCodes.has(code)) {
        return new AppError({ ...databaseUnavailable, cause: error });
      }
    }
  }
  if (database === undefined) return undefined;
  const { sqlState, constraint } = database;
  if (sqlState === '55P03' && constraint === 'applications_cv_user_busy') {
    return new AppError({
      code: 'CONFLICT',
      reason: 'application_cv_busy',
      message: 'Your CV is being updated. Please retry the submission.',
      cause: error,
    });
  }
  if (sqlState === '23001' && constraint === 'expert_personal_data_erased') {
    return new AppError({ ...expertErased, cause: error });
  }
  if (
    sqlState.startsWith('08') ||
    ['57014', '57P01', '57P02', '57P03', '53300'].includes(sqlState)
  ) {
    return new AppError({ ...databaseUnavailable, cause: error });
  }
  const spec =
    (CONSTRAINT_STATES.has(sqlState) && constraint !== undefined
      ? byConstraint.get(constraint)
      : undefined) ?? bySqlState[sqlState];
  return spec === undefined ? undefined : new AppError({ ...spec, cause: error });
}

/** Turns whatever a procedure threw into a tRPC error with the right code. */
export function toTrpcError(error: TRPCError): TRPCError {
  const appError = toAppError(error.cause ?? error);
  if (appError === undefined) return error;
  return new TRPCError({ code: appError.code, message: appError.message, cause: appError });
}

export interface ApiErrorData {
  code: TRPCError['code'];
  httpStatus: number;
  path: string | undefined;
  /** Stable identifier to branch on, e.g. `already_applied`. */
  reason: string;
  /** Quote this when reporting a problem; it is in the logs. */
  requestId: string;
  /** Only for `invalid_input`: messages by field path. */
  fieldErrors?: Record<string, string[]>;
  /** Only for `other_app_account`: the other app's address, from server config. */
  link?: string;
}

const INTERNAL_MESSAGE = 'Something went wrong. Please try again.';

/** Never lets a stack, SQL or an unexpected error's message out. */
export function formatTrpcError(opts: {
  shape: TRPCDefaultErrorShape;
  error: TRPCError;
  requestId: string | undefined;
  path?: string | undefined;
}): { message: string; code: TRPCDefaultErrorShape['code']; data: ApiErrorData } {
  const { shape, error } = opts;
  const data: ApiErrorData = {
    code: shape.data.code,
    httpStatus: shape.data.httpStatus,
    path: opts.path,
    reason: shape.data.code.toLowerCase(),
    requestId: opts.requestId ?? currentRequestId() ?? 'unknown',
  };
  const cause: unknown = error.cause;
  if (cause instanceof AppError) {
    return {
      code: shape.code,
      message: cause.message,
      data: {
        ...data,
        reason: cause.reason,
        ...(cause.link === undefined ? {} : { link: cause.link }),
      },
    };
  }
  if (error.code === 'BAD_REQUEST' && cause instanceof ZodError) {
    const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    for (const issue of cause.issues) {
      const field =
        issue.code === 'unrecognized_keys' ? '(input)' : issue.path.join('.') || '(input)';
      (fieldErrors[field] ??= []).push('This value is invalid.');
    }
    return {
      code: shape.code,
      message: 'Some of the values are not valid.',
      data: { ...data, reason: 'invalid_input', fieldErrors },
    };
  }
  if (error.code === 'INTERNAL_SERVER_ERROR') {
    return {
      code: shape.code,
      message: INTERNAL_MESSAGE,
      data: { ...data, reason: 'internal_error' },
    };
  }
  // Raised by tRPC itself (unknown procedure, bad JSON, ...). Its messages can
  // repeat what the client sent, so use a fixed one.
  return { code: shape.code, message: 'The request could not be handled.', data };
}
