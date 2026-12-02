import type { AppErrorCode } from '../../../api/src/core/errors/app-error';
import type { ApiErrorData } from '../../../api/src/errors';
import type { createApi } from '../trpc';

type Api = ReturnType<typeof createApi>;

export const account = {
  id: '9ccfa654-75c4-480d-9f07-d66285b02493',
  role: 'expert',
  fullName: 'Alex Example',
  email: 'alex@example.test',
} satisfies NonNullable<Awaited<ReturnType<Api['auth']['me']['query']>>['user']>;

export const requestId = 'c75a5110-7e27-4574-95ea-8e37d80a176d';

export type Reply = {
  data?: unknown;
  reason?: keyof typeof errors | keyof typeof flatErrors;
  status?: number;
  fields?: readonly string[];
  link?: string;
};

export const errors = {
  invalid_credentials: [401, -32001, 'UNAUTHORIZED', 'The email or password is incorrect.'],
  signed_out: [401, -32001, 'UNAUTHORIZED', 'Please sign in.'],
  wrong_site: [403, -32003, 'FORBIDDEN', 'This is not available here.'],
  other_app_account: [403, -32003, 'FORBIDDEN', 'This account belongs to the other app.'],
  not_found: [404, -32004, 'NOT_FOUND', 'This page does not exist.'],
  session_changed: [409, -32009, 'CONFLICT', 'Your session changed. Please try again.'],
  expert_erased: [409, -32009, 'CONFLICT', 'This expert’s personal data has been erased.'],
  email_taken: [409, -32009, 'CONFLICT', 'An account with this email already exists.'],
  try_again: [
    409,
    -32009,
    'CONFLICT',
    'Someone else changed this at the same time. Please try again.',
  ],
  rate_limited: [
    429,
    -32029,
    'TOO_MANY_REQUESTS',
    'Too many attempts. Please wait a few minutes and try again.',
  ],
  invalid_input: [400, -32600, 'BAD_REQUEST', 'Some of the values are not valid.'],
  signature_mismatch: [400, -32600, 'BAD_REQUEST', 'Type your name exactly as it is shown.'],
  database_unavailable: [
    503,
    -32603,
    'SERVICE_UNAVAILABLE',
    'The database is temporarily unavailable. Please try again.',
  ],
  internal_error: [500, -32603, 'INTERNAL_SERVER_ERROR', 'Something went wrong. Please try again.'],
} as const satisfies Record<string, readonly [number, number, AppErrorCode, string]>;

const flatErrors = {
  origin_not_allowed: [403, 'This request is not allowed.'],
  request_too_large: [413, 'The request is too large.'],
} as const;

export function wireReply(path: string, reply: Reply) {
  const headers = { 'x-request-id': requestId };
  const { reason } = reply;
  if (reason === 'origin_not_allowed' || reason === 'request_too_large') {
    const [status, message] = flatErrors[reason];
    if (reply.status !== undefined && reply.status !== status)
      throw new Error('Wrong flat error status');
    return Response.json({ error: { reason, message, requestId } }, { status, headers });
  }
  if (!reason) return Response.json({ result: { data: reply.data } }, { headers });

  const [status, numeric, code, message] = errors[reason];
  if (reply.status !== undefined && reply.status !== status)
    throw new Error('Wrong tRPC error status');
  const data = {
    code,
    httpStatus: status,
    path,
    reason,
    requestId,
    ...(reason === 'invalid_input' && reply.fields
      ? {
          fieldErrors: Object.fromEntries(
            reply.fields.map((name) => [name, ['This value is invalid.']]),
          ),
        }
      : {}),
    ...(reply.link === undefined ? {} : { link: reply.link }),
  } satisfies ApiErrorData;
  return Response.json({ error: { code: numeric, message, data } }, { status, headers });
}
