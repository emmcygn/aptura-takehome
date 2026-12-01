import { InvalidPayloadError } from '../registry/fields.js';

/** The parts of a database error that are safe to log and to act on. */
export interface DatabaseErrorInfo {
  sqlState: string;
  constraint: string | undefined;
}

const MAX_CAUSES = 5;

function causes(error: unknown): Error[] {
  const chain: Error[] = [];
  let current = error;
  while (current instanceof Error && chain.length < MAX_CAUSES) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function textField(error: object, name: string): string | undefined {
  const value: unknown = Reflect.get(error, name);
  return typeof value === 'string' ? value : undefined;
}

/** Finds the Postgres error in `error` or its causes (Drizzle wraps it). */
export function findDatabaseError(error: unknown): DatabaseErrorInfo | undefined {
  for (const candidate of causes(error)) {
    const code = textField(candidate, 'code');
    if (candidate.name === 'PostgresError' && code !== undefined && /^[0-9A-Z]{5}$/.test(code)) {
      return { sqlState: code, constraint: textField(candidate, 'constraint_name') };
    }
  }
  return undefined;
}

const SYSTEM_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'CONNECT_TIMEOUT',
  'QUEUE_TIMEOUT',
  'QUERY_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const ERROR_NAMES = new Set([
  'Error',
  'SyntaxError',
  'TypeError',
  'RangeError',
  'URIError',
  'PostgresError',
  'DrizzleQueryError',
  'TRPCError',
  'AppError',
  'AbortError',
  'TimeoutError',
  'DATABASE_URL',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
  'EMBEDDING_PROVIDER',
  'LLM_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
]);

function safeCode(error: Error): string | undefined {
  const code = textField(error, 'code');
  return code !== undefined && SYSTEM_CODES.has(code) ? code : undefined;
}

function safeName(error: Error): string {
  if (error instanceof InvalidPayloadError) return 'InvalidPayloadError';
  return ERROR_NAMES.has(error.name) ? error.name : 'Error';
}

export function errorLabel(error: unknown): string {
  const top = causes(error)[0];
  if (top === undefined) return 'UnknownError';
  const code = findDatabaseError(error)?.sqlState ?? causes(error).map(safeCode).find(Boolean);
  return code === undefined ? safeName(top) : `${safeName(top)} ${code}`;
}

export interface ErrorDescription {
  name: string;
  code?: string;
  sqlState?: string;
  constraint?: string;
  cause?: ErrorDescription;
}

/**
 * An error as it may be logged. Messages are left out on purpose, because they
 * quote data: Drizzle's list every query parameter (password hashes, CV text),
 * Postgres quotes the row, `JSON.parse` quotes its input, and HTTP clients
 * quote URLs. Stack strings can contain multiline messages and forged frames.
 */
export function describeError(error: unknown): ErrorDescription {
  const description = causes(error).reduceRight<ErrorDescription | undefined>(
    (cause, current) => describeOne(current, cause),
    undefined,
  );
  return description ?? { name: 'UnknownError' };
}

function describeOne(error: Error, cause: ErrorDescription | undefined): ErrorDescription {
  const database = error.name === 'PostgresError' ? findDatabaseError(error) : undefined;
  const code = database === undefined ? safeCode(error) : undefined;
  return {
    name: safeName(error),
    ...(code === undefined ? {} : { code }),
    ...(database === undefined ? {} : { sqlState: database.sqlState }),
    ...(database?.constraint === undefined || !/^[a-z_][a-z0-9_]{0,62}$/.test(database.constraint)
      ? {}
      : { constraint: database.constraint }),
    ...(cause === undefined ? {} : { cause }),
  };
}
