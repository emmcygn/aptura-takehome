import { TRPCClientError } from '@trpc/client';
import { describe, expect, it } from 'vitest';
import { ConnectionError, describeProblem, HttpFailure } from './problems';

const requestId = 'c75a5110-7e27-4574-95ea-8e37d80a176d';
const path = 'applications.submit';
const read = (body: unknown, status = 429) => new HttpFailure(new Response(null, { status }), body);

const data = {
  code: 'TOO_MANY_REQUESTS',
  httpStatus: 429,
  path,
  reason: 'rate_limited',
  requestId,
};
const trpcError = { code: -32029, message: 'Too many attempts.', data };
const flatError = { reason: 'rate_limited', message: 'Too many attempts.', requestId };

describe('the format of an error reply', () => {
  it('records a valid tRPC reply and its path', () => {
    expect(read({ error: trpcError })).toMatchObject({
      format: 'trpc',
      path,
      reason: 'rate_limited',
    });
  });

  it('records a valid flat reply, and never takes a path from it', () => {
    const failure = read({ error: { ...flatError, path } });
    expect(failure).toMatchObject({ format: 'flat', reason: 'rate_limited' });
    expect(failure.path).toBeUndefined();
  });

  it.each([
    ['nothing', undefined],
    ['text', 'rate_limited'],
    [
      'a status that does not match',
      { error: { ...trpcError, data: { ...data, httpStatus: 400 } } },
    ],
    ['no tRPC number', { error: { message: 'no', data } }],
    ['no tRPC code', { error: { ...trpcError, data: { ...data, code: undefined } } }],
    ['a flat error with no request ID', { error: { ...flatError, requestId: undefined } }],
    ['a batch of one', [{ error: trpcError }]],
    ['a batch of two calls', [{ result: { data: null } }, { error: trpcError }]],
  ])('gives no reason, format or path for %s', (_name, body) => {
    const failure = read(body);
    expect(failure.reason).toBeUndefined();
    expect(failure.format).toBeUndefined();
    expect(failure.path).toBeUndefined();
  });

  it.each([
    ['a result too', { result: { data: null }, error: trpcError }],
    ['no message', { error: { ...trpcError, message: undefined } }],
    ['flat fields too', { error: { ...trpcError, ...flatError } }],
    ['a flat reason too', { error: { ...trpcError, reason: 'rate_limited' } }],
    ['a flat request ID too', { error: { ...trpcError, requestId } }],
  ])('still reads the reason, but gives no format or path, for tRPC with %s', (_name, body) => {
    const failure = read(body);
    // The reason is read exactly as before, so nothing people see changes.
    expect(failure.reason).toBe('rate_limited');
    expect(failure.format).toBeUndefined();
    expect(failure.path).toBeUndefined();
  });

  it('gives no format for a flat error that also has a result', () => {
    const failure = read({ result: { data: null }, error: flatError });
    expect(failure.reason).toBe('rate_limited');
    expect(failure.format).toBeUndefined();
  });

  it.each([undefined, null, 7, '', 'two,paths', 'has space', `a${'b'.repeat(200)}`])(
    'keeps the tRPC format but no path when the path is %j',
    (bad) => {
      const failure = read({ error: { ...trpcError, data: { ...data, path: bad } } });
      expect(failure.format).toBe('trpc');
      expect(failure.path).toBeUndefined();
    },
  );

  it('gives no format for a reply with a success status', () => {
    const failure = read({ error: { ...trpcError, data: { ...data, httpStatus: 200 } } }, 200);
    expect(failure.reason).toBeUndefined();
    expect(failure.format).toBeUndefined();
    expect(failure.path).toBeUndefined();
  });
});

describe('describeProblem', () => {
  it('returns the format and path, also from inside a tRPC client error', () => {
    const failure = read({ error: trpcError });
    expect(describeProblem(failure)).toMatchObject({ format: 'trpc', path });
    expect(describeProblem(TRPCClientError.from(failure))).toMatchObject({ format: 'trpc', path });
    expect(describeProblem(read({ error: flatError }))).toMatchObject({
      format: 'flat',
      path: undefined,
    });
  });

  it('has neither for an error that is not a reply', () => {
    for (const error of [new ConnectionError(), new Error('lost'), undefined]) {
      const problem = describeProblem(error);
      expect(problem.format).toBeUndefined();
      expect(problem.path).toBeUndefined();
    }
  });

  it('shows the same thing for both formats, and never shows the path', () => {
    const { format, path: shown, ...trpc } = describeProblem(read({ error: trpcError }));
    const {
      format: flatFormat,
      path: flatPath,
      ...flat
    } = describeProblem(read({ error: flatError }));
    expect([format, shown, flatFormat, flatPath]).toEqual(['trpc', path, 'flat', undefined]);
    expect(trpc).toEqual(flat);
    expect(JSON.stringify(trpc)).not.toContain(path);
  });
});
