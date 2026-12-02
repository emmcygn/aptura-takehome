// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../../problems';
import {
  isFinalError,
  requestOptions,
  retryAfterMs,
  useLoaded,
  REQUEST_TIMEOUT_MS,
} from './delivery-api';

vi.mock('../../router', async () => (await import('./test-kit')).routerMock());
vi.mock('@tanstack/react-router', async () => (await import('./test-kit')).reactRouterMock());

function failure(status: number, reason: string, retryAfter?: string) {
  const code = { 408: 'TIMEOUT', 409: 'CONFLICT', 429: 'TOO_MANY_REQUESTS' }[status] ?? 'FORBIDDEN';
  const response = new Response(null, {
    status,
    headers: retryAfter ? { 'retry-after': retryAfter } : {},
  });
  const body = {
    error: { message: 'no', code: -32603, data: { code, httpStatus: status, reason } },
  };
  return new TRPCClientError('no', { cause: new HttpFailure(response, body) });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('which errors are worth sending again', () => {
  it.each([
    ['a lost connection', new Error('offline')],
    ['408', failure(408, 'timeout')],
    ['409 try_again', failure(409, 'try_again')],
    ['429', failure(429, 'rate_limited')],
    ['503', failure(503, 'not_ready')],
  ])('retries %s unchanged', (_name, error) => {
    expect(isFinalError(error)).toBe(false);
  });

  it.each([
    ['403', failure(403, 'wrong_role')],
    ['404', failure(404, 'not_found')],
    ['409 other', failure(409, 'request_id_reused')],
    ['400', failure(400, 'invalid_input')],
  ])('treats %s as final', (_name, error) => {
    expect(isFinalError(error)).toBe(true);
  });
});

describe('Retry-After', () => {
  it('reads whole seconds, with a sensible ceiling', () => {
    expect(retryAfterMs(failure(429, 'rate_limited', '7'))).toBe(7_000);
    expect(retryAfterMs(failure(429, 'rate_limited', '86400'))).toBe(60_000);
  });
  it('ignores anything else', () => {
    expect(retryAfterMs(failure(429, 'rate_limited'))).toBeUndefined();
    expect(retryAfterMs(failure(429, 'rate_limited', 'soon'))).toBeUndefined();
    expect(retryAfterMs(new Error('x'))).toBeUndefined();
  });
});

describe('requestOptions', () => {
  it('gives up after the timeout', () => {
    const { signal } = requestOptions();
    vi.advanceTimersByTime(REQUEST_TIMEOUT_MS - 1);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
  });
  it('also follows the caller', () => {
    const parent = new AbortController();
    const { signal } = requestOptions(parent.signal);
    parent.abort();
    expect(signal.aborted).toBe(true);
  });
});

describe('useLoaded', () => {
  it('keeps what it has when a later reload fails, and says so', async () => {
    const load = vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useLoaded(load, 'k'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.state).toMatchObject({ status: 'ready', data: 'first' });
    act(() => result.current.reload());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.state).toMatchObject({ status: 'ready', data: 'first' });
    expect(
      result.current.state.status === 'ready' && result.current.state.refreshError,
    ).toBeTruthy();
  });

  it('takes the new data after a successful reload and clears the problem', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce('first')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('second');
    const { result } = renderHook(() => useLoaded(load, 'k'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => result.current.reload());
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => result.current.reload());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.state).toMatchObject({ status: 'ready', data: 'second' });
    expect(
      result.current.state.status === 'ready' && result.current.state.refreshError,
    ).toBeFalsy();
  });

  it('shows an error when the first load fails', async () => {
    const load = vi.fn().mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useLoaded(load, 'k'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.state.status).toBe('error');
  });

  it('gives up on a first load that hangs', async () => {
    const load = vi.fn(() => new Promise<string>(() => undefined));
    const { result } = renderHook(() => useLoaded(load, 'k'));
    await act(() => vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 10));
    expect(result.current.state.status).toBe('error');
  });
});
