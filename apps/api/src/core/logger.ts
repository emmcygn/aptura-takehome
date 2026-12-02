import type { Logger as PortsLogger } from '@aptura/ports';
import { pino, type DestinationStream, type Logger } from 'pino';
import { jobRegistry } from '../registry.js';
import { describeErrorForLog } from './errors/describe-error.js';
import { currentRequestId } from './request-context.js';

export type AppLogger = Logger;

/** Never logged, whatever they are nested in (one level deep). */
const SECRET_FIELDS = [
  'password',
  'passwordHash',
  'token',
  'tokenHash',
  'cookie',
  'authorization',
  'headers',
  'body',
  'payload',
  'url',
  'signUrl',
  'text',
  'html',
  'parsedCv',
];

/**
 * Structured JSON logs. Log ids, names, codes and counts. Errors go in as
 * `{ err }`, which keeps their class, code, redacted first message line and
 * runtime stack frames (see `describeErrorForLog`). Every line carries the
 * request ID while a request is running.
 */
export function createLogger(
  service: 'api' | 'worker',
  destination?: DestinationStream,
): AppLogger {
  const options = {
    level: 'info',
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    mixin: () => {
      const requestId = currentRequestId();
      return requestId === undefined ? {} : { requestId };
    },
    serializers: { err: describeErrorForLog, error: describeErrorForLog },
    redact: {
      paths: SECRET_FIELDS.flatMap((name) => [name, `*.${name}`]),
      censor: '[redacted]',
    },
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}

/**
 * The logger the port adapters use. They log `error` as message text, which
 * could quote anything, so only the fields that are safe by type go through.
 */
export function portsLogger(log: AppLogger): PortsLogger {
  const safe = (fields: Record<string, unknown> = {}) => ({
    messageId:
      typeof fields.messageId === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(fields.messageId)
        ? fields.messageId
        : undefined,
    job: typeof fields.name === 'string' && jobRegistry.has(fields.name) ? fields.name : undefined,
    attempt:
      typeof fields.attempt === 'number' && Number.isSafeInteger(fields.attempt)
        ? fields.attempt
        : undefined,
  });
  return {
    warn: (message, fields) => log.warn(safe(fields), message),
    error: (message, fields) => log.error(safe(fields), message),
  };
}
