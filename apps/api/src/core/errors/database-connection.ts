import { AppError } from './app-error.js';

export const databaseUnavailable = {
  code: 'SERVICE_UNAVAILABLE',
  reason: 'database_unavailable',
  message: 'The database is temporarily unavailable. Please try again.',
} as const;
export const databaseConnectionCodes = new Set([
  'CONNECT_TIMEOUT',
  'QUEUE_TIMEOUT',
  'QUERY_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
/** A raw connection failure at the boundary of a DB-only operation. */
export function rethrowDatabaseError(error: unknown): never {
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    databaseConnectionCodes.has(error.code)
  ) {
    throw new AppError({ ...databaseUnavailable, cause: error });
  }
  throw error;
}
