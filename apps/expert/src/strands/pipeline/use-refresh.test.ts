// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REFRESH_LIMIT_MS, withLimit } from './use-refresh';

// Nothing here uses the session code, so faking timers is safe and proves the exact limit.
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Records what the wait gave, so a test can also show that it has not finished. */
function watch<T>(result: Promise<T>) {
  const seen: T[] = [];
  void result.then((value) => seen.push(value));
  return seen;
}

it('waits exactly 30 seconds for work that never ends', async () => {
  expect(REFRESH_LIMIT_MS).toBe(30_000);
  const seen = watch(withLimit(new Promise(() => undefined)).result);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(seen).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(seen).toEqual([{ ok: false }]);
});

it('ends the wait at once when it is cancelled, and leaves no timer', async () => {
  const { result, cancel } = withLimit(new Promise(() => undefined));
  const seen = watch(result);
  cancel();
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toEqual([{ ok: false }]);
  expect(vi.getTimerCount()).toBe(0);
});

it('gives the value, or says the work failed, and leaves no timer', async () => {
  expect(await withLimit(Promise.resolve('read')).result).toEqual({ ok: true, value: 'read' });
  expect(await withLimit(Promise.reject(new Error('lost'))).result).toEqual({ ok: false });
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores work that ends after the limit', async () => {
  let finish: (value: string) => void = () => undefined;
  const work = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const seen = watch(withLimit(work).result);
  await vi.advanceTimersByTimeAsync(REFRESH_LIMIT_MS);
  finish('late');
  await work;
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toEqual([{ ok: false }]);
});
