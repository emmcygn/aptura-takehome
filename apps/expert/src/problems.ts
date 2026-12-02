import { TRPCClientError } from '@trpc/client';
import { SITE } from './site';

/** The app for the other role. */
const OTHER_APP = String(SITE) === 'expert' ? 'ops' : 'expert';

export class ConnectionError extends Error {}

export class SessionFenceError extends Error {
  constructor(readonly kind: 'unavailable' | 'unsettled' | 'superseded') {
    super('Session could not be verified');
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function hasResult(body: unknown) {
  const result = field(body, 'result');
  return (
    field(body, 'error') === undefined &&
    typeof result === 'object' &&
    result !== null &&
    Object.hasOwn(result, 'data')
  );
}

/**
 * Which of the API's two error formats a reply has, or undefined if that is not clear. This is
 * stricter than reading a reason. It does not prove who sent the reply.
 */
function replyFormat(body: unknown, data: unknown): 'trpc' | 'flat' | undefined {
  const error = field(body, 'error');
  if (
    data === undefined ||
    field(body, 'result') !== undefined ||
    typeof field(error, 'message') !== 'string'
  ) {
    return undefined;
  }
  if (data === error) return 'flat';
  // A tRPC error has these only inside `data`.
  return field(error, 'reason') === undefined && field(error, 'requestId') === undefined
    ? 'trpc'
    : undefined;
}

function safeRequestId(value: unknown) {
  return typeof value === 'string' && /^[a-z\d-]{1,80}$/i.test(value) ? value : undefined;
}

/** Another Aptura app's address: https, or http on this machine only. Nothing else is linked. */
function appLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 200) return undefined;
  try {
    const url = new URL(value);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return undefined;
    if (url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export class HttpFailure extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  /** Undefined if the reply is not clearly one format. Then its reason proves nothing. */
  readonly format: 'trpc' | 'flat' | undefined;
  /** The procedure a valid tRPC error names. Only for checks in code: never show or log it. */
  readonly path: string | undefined;
  readonly requestId: string | undefined;
  readonly retryAfter: string | undefined;
  /** Only for `other_app_account`: where that account signs in. */
  readonly link: string | undefined;
  readonly fields: Partial<Record<'email' | 'password' | 'fullName', true>> = {};

  constructor(response: Response, body: unknown) {
    super('API request failed');
    this.status = response.status;
    const error = field(body, 'error');
    const details = field(error, 'data');
    const data = response.ok
      ? undefined
      : typeof field(error, 'code') === 'number' &&
          typeof field(details, 'code') === 'string' &&
          field(details, 'httpStatus') === response.status
        ? details
        : details === undefined &&
            field(error, 'code') === undefined &&
            typeof field(error, 'message') === 'string' &&
            safeRequestId(field(error, 'requestId'))
          ? error
          : undefined;
    const reason = field(data, 'reason');
    this.reason =
      typeof reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : undefined;
    this.format = replyFormat(body, data);
    const path = this.format === 'trpc' ? field(data, 'path') : undefined;
    this.path = typeof path === 'string' && /^[A-Za-z0-9_.]{1,100}$/.test(path) ? path : undefined;
    this.requestId =
      safeRequestId(response.headers.get('x-request-id')) ??
      safeRequestId(field(data, 'requestId'));
    this.link = this.reason === 'other_app_account' ? appLink(field(data, 'link')) : undefined;
    const retryAfter = response.headers.get('retry-after');
    if (
      retryAfter &&
      (/^\d{1,8}$/.test(retryAfter) ||
        /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter))
    )
      this.retryAfter = retryAfter;
    if (this.reason === 'invalid_input') {
      for (const name of ['email', 'password', 'fullName'] as const) {
        if (Array.isArray(field(field(data, 'fieldErrors'), name))) this.fields[name] = true;
      }
    }
  }
}

const messages: Readonly<Partial<Record<string, string>>> = {
  invalid_credentials: 'The email or password is incorrect.',
  email_taken: 'An account with this email already exists.',
  origin_not_allowed: 'This request was blocked. Open the app at its usual address and try again.',
  invalid_input: 'Check the highlighted fields and try again.',
  already_exists: 'This could not be saved because it already exists.',
  related_record_conflict: 'A related record changed. Reopen this page and try again.',
  record_locked: 'This record can no longer be changed.',
  precondition_failed: 'Complete the previous steps and try again.',
  bad_request: 'Check your information and try again.',
  session_changed: 'Your session changed. Check your session before continuing.',
  expert_erased: 'Your personal data has been erased. This action is unavailable.',
  signed_out: 'Your session has ended. Please sign in again.',
  wrong_role: 'This action is unavailable for your account.',
  not_found: 'This page is unavailable.',
  expired: 'This link is unavailable or has expired.',
  signature_mismatch: 'Type your name as it is shown.',
  try_again: 'Someone else made a change at the same time. Please try again.',
  conflict: 'This has changed. Check the current information and try again.',
  request_too_large: 'This request is too large.',
};

function retryTiming(header: string | undefined) {
  if (!header) return undefined;
  const seconds = /^\d{1,8}$/.test(header)
    ? Number(header)
    : Math.ceil((Date.parse(header) - Date.now()) / 1000);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.ceil(seconds / 60);
  return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export type ProblemContext = 'sign-in' | 'sign-up' | 'fake' | 'page';

export function describeProblem(error: unknown, context: ProblemContext = 'page') {
  const cause = error instanceof TRPCClientError ? error.cause : error;
  const failure = cause instanceof HttpFailure ? cause : undefined;
  const { reason, format, path, requestId, fields, status } = failure ?? {};
  const offline = cause instanceof ConnectionError;
  const timing = retryTiming(failure?.retryAfter);
  let message = 'Something went wrong. Please try again.';
  if (cause instanceof SessionFenceError) {
    message =
      cause.kind === 'unavailable'
        ? 'This browser could not coordinate your session. Allow site storage and try again in a supported browser.'
        : cause.kind === 'superseded'
          ? 'Your session changed in another tab. Please try again.'
          : 'An earlier sign-in or sign-out could still affect your session. We cannot safely show your account.';
  } else if (offline) {
    message = 'We could not connect. Check your connection and try again.';
  } else if (status === 503) {
    message = timing
      ? `The service is temporarily unavailable. Try again in ${timing}.`
      : 'The service is temporarily unavailable. Please try again.';
  } else if (reason === 'wrong_site') {
    if (context === 'sign-up') message = 'Account creation is available in the expert portal.';
    else if (context === 'sign-in') {
      message = `This sign-in page is for ${String(SITE) === 'expert' ? 'expert' : 'operations'} accounts.`;
    } else message = 'This action is unavailable in this app.';
  } else if (reason === 'other_app_account') {
    message = `This is an ${OTHER_APP} account. Sign in at the ${OTHER_APP} app.`;
  } else if (reason === 'rate_limited' || status === 429) {
    message = timing
      ? `Too many attempts. Try again in ${timing}.`
      : 'Too many attempts. Please wait a few minutes and try again.';
  } else if (context === 'fake' && (status === 404 || status === 410 || reason === 'expired')) {
    message = 'This link is unavailable or has expired.';
  } else if (
    reason &&
    Object.hasOwn(messages, reason) &&
    (reason !== 'email_taken' || context === 'sign-up')
  ) {
    message = messages[reason] ?? message;
  }
  return {
    message,
    status,
    reason,
    format,
    path,
    requestId,
    fields,
    link: reason === 'other_app_account' ? failure?.link : undefined,
    otherApp: OTHER_APP,
    retryable: offline || (typeof status === 'number' && status >= 500),
    uncertain: offline || status === undefined || status < 400 || status >= 500,
    unavailable: status === 404 || status === 410 || reason === 'expired',
  };
}
