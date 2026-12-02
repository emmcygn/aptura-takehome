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

/** What the logs keep of one error: the description above, plus where and why. */
export interface LoggedError extends Omit<ErrorDescription, 'cause'> {
  /** The class that threw it. Code, not data, so it is kept even when `name` is not. */
  type?: string;
  /** The first line of the message, with personal data taken out. */
  message?: string;
  /** Up to 12 `at` frames that the runtime recorded, never text from the message. */
  stack?: string[];
  cause?: LoggedError;
}

const MAX_MESSAGE = 300;
const MAX_FRAMES = 12;
const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
/** A frame the runtime writes: `at fn (/path/file.js:1:2)`, `at /path/file.js:1:2` or `node:`. */
const FRAME =
  /^at (?:(?:async )?[\w$.<>[\] ]{1,120} \()?(?:file:\/\/|node:|\/)[^\s()]{1,300}:\d+:\d+\)?$/;

/**
 * Takes the personal data out of an error message: anything quoted, email
 * addresses, URLs, long numbers, and what follows `params:` (Drizzle lists
 * query parameters there). Only the first line is kept. A database error
 * quotes its query and row, so its message is left out whole.
 */
export function redactErrorMessage(message: string): string {
  const firstLine = message.split(/\r?\n/, 1)[0] ?? '';
  return firstLine
    .replace(/\bparams:.*$/i, 'params: [redacted]')
    .replace(/"[^"]*"|'[^']*'|`[^`]*`|“[^”]*”/g, '[quoted]')
    .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, '[url]')
    .replace(/[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\+?\d[\d ()-]{5,}\d/g, '[number]')
    .slice(0, MAX_MESSAGE);
}

function framesOf(error: Error): string[] | undefined {
  const { stack, message } = error;
  if (typeof stack !== 'string') return undefined;
  // Frames come after the message. Skipping past it drops frames a message forges.
  const at = message === '' ? stack.indexOf('\n') : stack.indexOf(message);
  if (at < 0) return undefined;
  const rest = stack.slice(at + message.length);
  const frames = rest
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => FRAME.test(line))
    .slice(0, MAX_FRAMES);
  return frames.length === 0 ? undefined : frames;
}

/** Database and connection errors quote queries, rows and hosts; their codes say enough. */
/**
 * Built-in classes carry whatever text the code that threw them chose, often
 * data. Our own subclasses (AppError, BlobPutRejectedError, ...) carry fixed text.
 */
const BUILT_IN = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'ReferenceError',
  'AggregateError',
  'DOMException',
]);

function hidesMessage(error: Error): boolean {
  return (
    BUILT_IN.has(error.constructor.name) ||
    safeCode(error) !== undefined ||
    error.message.startsWith('Failed query') ||
    error.name === 'PostgresError' ||
    error.name === 'DrizzleQueryError' ||
    error.constructor.name === 'DrizzleQueryError' ||
    findDatabaseError(error) !== undefined
  );
}

/**
 * An error for the logs (the pino `err` serializer). It adds the class, the
 * redacted first line of the message and the runtime's stack frames to
 * `describeError`, so a 500 can be traced from its request ID. Database and
 * connection errors keep only their codes, because their messages quote
 * queries, rows and hosts.
 */
export function describeErrorForLog(error: unknown): LoggedError {
  const chain = causes(error);
  const logged = chain.reduceRight<LoggedError | undefined>((cause, current) => {
    const base = describeOne(current, undefined);
    const type = current.constructor.name;
    const message = hidesMessage(current) ? undefined : redactErrorMessage(current.message);
    const stack = framesOf(current);
    return {
      ...base,
      ...(IDENTIFIER.test(type) && type !== base.name ? { type } : {}),
      ...(message === undefined || message === '' ? {} : { message }),
      ...(stack === undefined ? {} : { stack }),
      ...(cause === undefined ? {} : { cause }),
    };
  }, undefined);
  return logged ?? { name: 'UnknownError' };
}
