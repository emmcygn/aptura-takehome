import { expect, it } from 'vitest';
import { AppError } from '../../../api/src/core/errors/app-error';
import { formatTrpcError } from '../../../api/src/errors';
import { errors, requestId, wireReply } from './wire';

it.each(Object.keys(errors) as (keyof typeof errors)[])(
  'uses the API error format for %s',
  async (reason) => {
    const [httpStatus, numeric, code, message] = errors[reason];
    const path = 'auth.signIn';
    const cause = reason === 'internal_error' ? undefined : new AppError({ code, reason, message });
    const error = Object.assign(new Error(message), { code, cause });
    const formatted = formatTrpcError({
      error,
      shape: { code: numeric, message, data: { code, httpStatus, path } },
      requestId,
      path,
    });
    const response = wireReply(path, { reason });
    expect(response.status).toBe(httpStatus);
    expect(response.headers.get('x-request-id')).toBe(requestId);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.json()).toEqual({ error: formatted });
  },
);
