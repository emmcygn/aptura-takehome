/** The tRPC error codes the API uses on purpose. */
export type AppErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PRECONDITION_FAILED'
  | 'TOO_MANY_REQUESTS'
  | 'INTERNAL_SERVER_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'TIMEOUT';

/**
 * An error the caller is meant to see. `reason` is a stable identifier for
 * code to branch on; `message` is shown to people, so it must never contain
 * internal details or personal data. It knows nothing about tRPC, so code that
 * also runs in the worker can throw it.
 */
export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly reason: string;
  /** A link from server config that helps the caller, e.g. the other app's address. */
  readonly link: string | undefined;

  constructor(spec: {
    code: AppErrorCode;
    reason: string;
    message: string;
    link?: string;
    cause?: unknown;
  }) {
    super(spec.message, { cause: spec.cause });
    this.name = 'AppError';
    this.code = spec.code;
    this.reason = spec.reason;
    this.link = spec.link;
  }
}
