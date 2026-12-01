import type { AppRouter } from '@aptura/api';
import { TRPCClientError } from '@trpc/client';
import { SITE } from './site';

export class ConnectionError extends Error {}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

export function readFailure(body: unknown) {
  const error = field(body, 'error');
  const data = field(error, 'data') ?? error;
  const reason = field(data, 'reason');
  const requestId = field(data, 'requestId');
  return {
    reason: typeof reason === 'string' ? reason : undefined,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  };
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
  signed_out: 'Your session has ended. Please sign in again.',
  wrong_role: 'This action is unavailable for your account.',
  not_found: 'This page is unavailable.',
  expired: 'This link is unavailable or has expired.',
  signature_mismatch: 'Type your name as it is shown.',
  try_again: 'Someone else made a change at the same time. Please try again.',
  conflict: 'This has changed. Check the current information and try again.',
  request_too_large: 'This request is too large.',
};

function rateLimitMessage(header: string | null | undefined) {
  if (header) {
    const seconds = /^\d{1,8}$/.test(header)
      ? Number(header)
      : Math.ceil((Date.parse(header) - Date.now()) / 1000);
    if (Number.isSafeInteger(seconds) && seconds > 0) {
      if (seconds < 60)
        return `Too many attempts. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
      const minutes = Math.ceil(seconds / 60);
      return `Too many attempts. Try again in about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
    }
  }
  return 'Too many attempts. Please wait a few minutes and try again.';
}

export type ProblemContext = 'sign-in' | 'sign-up' | 'fake' | 'page';

export function describeProblem(error: unknown, context: ProblemContext = 'page') {
  const rpc = error instanceof TRPCClientError ? (error as TRPCClientError<AppRouter>) : undefined;
  const response: unknown = rpc?.meta?.response;
  const headers = response instanceof Response ? response.headers : undefined;
  const raw = readFailure(rpc?.meta?.responseJSON);
  const reason = rpc?.data?.reason ?? raw.reason;
  const rawRequestId = rpc?.data?.requestId ?? raw.requestId ?? headers?.get('x-request-id');
  const requestId =
    typeof rawRequestId === 'string' && /^[a-z\d-]{1,80}$/i.test(rawRequestId)
      ? rawRequestId
      : undefined;
  const fields = rpc?.data?.fieldErrors;
  const offline = error instanceof ConnectionError || rpc?.cause instanceof ConnectionError;
  const status = response instanceof Response ? response.status : rpc?.data?.httpStatus;
  let message = 'Something went wrong. Please try again.';
  if (offline) {
    message = 'We could not connect. Check your connection and try again.';
  } else if (reason === 'wrong_site') {
    if (context === 'sign-up') message = 'Account creation is available in the expert portal.';
    else if (context === 'sign-in') {
      message = `This sign-in page is for ${String(SITE) === 'expert' ? 'expert' : 'operations'} accounts.`;
    } else message = 'This action is unavailable in this app.';
  } else if (reason === 'rate_limited' || status === 429) {
    message = rateLimitMessage(headers?.get('retry-after'));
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
    reason,
    requestId,
    fields,
    retryable: offline || (typeof status === 'number' && status >= 500),
    uncertain: offline || status === undefined || status >= 500,
    unavailable: status === 404 || status === 410 || reason === 'expired',
  };
}
