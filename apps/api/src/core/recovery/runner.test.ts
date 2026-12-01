import { getEventListeners } from 'node:events';
import type { Db } from '@aptura/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecoveryHook } from '../hooks.js';
import { silentLogger } from '../../testing/logger.js';
import { createRecoveryRunner, type RecoveryLease, type RecoveryLeaseProvider } from './runner.js';

const db = {} as Db;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function hook(name = 'recover.cv', intervalMs = 100, batchSize = 7) {
  return { name, intervalMs, batchSize, run: vi.fn<RecoveryHook['run']>().mockResolvedValue() };
}

function lease() {
  const loss = new AbortController();
  const release = vi.fn<RecoveryLease['release']>().mockResolvedValue();
  return { loss, release, lost: loss.signal };
}

function setup(hooks: readonly RecoveryHook[]) {
  const held = lease();
  const acquire = vi.fn<RecoveryLeaseProvider['tryAcquire']>().mockResolvedValue(held);
  const log = { ...silentLogger, warn: vi.fn() };
  const runner = createRecoveryRunner({ db, hooks, leases: { tryAcquire: acquire }, log });
  return { runner, acquire, held, log };
}

describe('recovery runner', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('runs a limited batch at startup and on each hook’s interval, with idempotent start and stop', async () => {
    const fast = hook('fast', 100);
    const slow = hook('slow', 250, 9);
    const { runner, acquire, held } = setup([fast, slow]);
    runner.start();
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(acquire.mock.calls.map(([name]) => name)).toEqual(['fast', 'slow']);
    expect(fast.run).toHaveBeenCalledExactlyOnceWith({
      db,
      limit: 7,
      signal: expect.any(AbortSignal),
    });
    expect(slow.run).toHaveBeenCalledExactlyOnceWith({
      db,
      limit: 9,
      signal: expect.any(AbortSignal),
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(fast.run).toHaveBeenCalledTimes(3);
    expect(slow.run).toHaveBeenCalledTimes(2);
    expect(held.release).toHaveBeenCalledTimes(5);
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(0);
    const stopping = runner.stop();
    expect(runner.stop()).toBe(stopping);
    expect(await stopping).toEqual({ unfinished: [] });
    runner.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(acquire).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates failures and logs a safe description', async () => {
    const bad = hook('bad');
    const good = hook('good');
    const { runner, acquire, log } = setup([bad, good]);
    const secret = 'private@example.test';
    bad.run.mockRejectedValueOnce(new TypeError(secret, { cause: new Error(secret) }));
    acquire.mockRejectedValueOnce(new Error(secret));
    runner.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(good.run).toHaveBeenCalledTimes(2);
    expect(bad.run).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls).toEqual([
      [{ failure: 'Error', hookIndex: 0 }, 'recovery pass failed'],
      [{ failure: 'TypeError', hookIndex: 0 }, 'recovery pass failed'],
    ]);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(secret);
    await vi.advanceTimersByTimeAsync(100);
    expect(bad.run).toHaveBeenCalledTimes(2);
    await runner.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips ticks during a slow pass while other hooks keep running', async () => {
    const batch = deferred<void>();
    const slow = hook('slow');
    const fast = hook('fast');
    slow.run.mockReturnValueOnce(batch.promise);
    const { runner, acquire } = setup([slow, fast]);
    runner.start();
    await vi.advanceTimersByTimeAsync(350);
    expect(acquire.mock.calls.filter(([name]) => name === 'slow')).toHaveLength(1);
    expect(slow.run).toHaveBeenCalledOnce();
    expect(fast.run).toHaveBeenCalledTimes(4);
    batch.resolve();
    await vi.advanceTimersByTimeAsync(50);
    expect(slow.run).toHaveBeenCalledTimes(2);
    await runner.stop();
  });

  it('skips a missing or already lost lease and cancels a running pass on lease loss', async () => {
    const batch = deferred<void>();
    const task = hook();
    const { runner, acquire, held } = setup([task]);
    const stale = lease();
    stale.loss.abort(new Error('private stale reason'));
    acquire.mockResolvedValueOnce(null).mockResolvedValueOnce(stale);
    task.run.mockReturnValueOnce(batch.promise);
    runner.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(task.run).not.toHaveBeenCalled();
    expect(stale.release).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    const signal = task.run.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(1);
    held.loss.abort(new Error('private loss reason'));
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toMatchObject({ name: 'AbortError' });
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(task.run).toHaveBeenCalledOnce();
    expect(held.release).not.toHaveBeenCalled();
    batch.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.release).toHaveBeenCalledOnce();
    await runner.stop();
  });

  it('cancels a pass on shutdown and waits for the hook and lease release', async () => {
    const batch = deferred<void>();
    const unlock = deferred<void>();
    const task = hook();
    const { runner, held } = setup([task]);
    task.run.mockReturnValueOnce(batch.promise);
    held.release.mockReturnValueOnce(unlock.promise);
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = vi.fn();
    const stopping = runner.stop().then(stopped);
    expect(task.run.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(stopped).not.toHaveBeenCalled();
    expect(task.run).toHaveBeenCalledOnce();
    expect(held.release).not.toHaveBeenCalled();
    batch.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.release).toHaveBeenCalledOnce();
    expect(stopped).not.toHaveBeenCalled();
    unlock.resolve();
    await stopping;
    expect(stopped).toHaveBeenCalledExactlyOnceWith({ unfinished: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a hook that ignores cancellation at the fixed deadline and keeps its lease until it ends', async () => {
    const batch = deferred<void>();
    const task = hook();
    const { runner, held } = setup([task]);
    task.run.mockReturnValueOnce(batch.promise);
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = runner.stop();
    const stopped = vi.fn();
    void stopping.then(stopped);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await stopping).toEqual({ unfinished: [task.name] });
    expect(runner.stop()).toBe(stopping);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(0);
    expect(held.release).not.toHaveBeenCalled();
    batch.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.release).toHaveBeenCalledOnce();
    expect(task.run).toHaveBeenCalledOnce();
  });

  it('cancels acquisition, releases a late lease, and never starts the hook', async () => {
    const acquisition = deferred<RecoveryLease>();
    const task = hook();
    const { runner, acquire, held } = setup([task]);
    acquire.mockReturnValueOnce(acquisition.promise);
    runner.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(acquire).toHaveBeenCalledOnce();
    const stopping = runner.stop();
    expect(acquire.mock.calls[0]?.[1].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stopping).toEqual({ unfinished: [task.name] });
    acquisition.resolve(held);
    await vi.advanceTimersByTimeAsync(0);
    expect(task.run).not.toHaveBeenCalled();
    expect(held.release).toHaveBeenCalledOnce();
    expect(getEventListeners(held.lost, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reschedules after a release failure', async () => {
    const task = hook();
    const { runner, held, log } = setup([task]);
    held.release.mockRejectedValueOnce(new Error('private unlock reason'));
    runner.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(task.run).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private unlock reason');
    await runner.stop();
  });

  it('can stop before starting and leaves no timers or work', async () => {
    const { runner, acquire } = setup([hook()]);
    expect(await runner.stop()).toEqual({ unfinished: [] });
    runner.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(acquire).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])('rejects interval %s', (interval) => {
    expect(() => setup([hook('valid', interval)])).toThrow('Invalid recovery hook interval');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects batch size %s',
    (size) => {
      expect(() => setup([hook('valid', 100, size)])).toThrow('Invalid recovery hook batch size');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('rejects duplicate or blank names before scheduling any work', () => {
    expect(() => setup([hook(), hook()])).toThrow('Duplicate recovery hook name');
    expect(() => setup([hook(), hook(' ')])).toThrow('Invalid recovery hook name');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('never reports a successful pass after shutdown cancels the hook', async () => {
  vi.useFakeTimers();
  try {
    const task = hook();
    const batch = deferred<void>();
    task.run.mockReturnValueOnce(batch.promise);
    const held = lease();
    const info = vi.fn();
    const runner = createRecoveryRunner({
      db,
      hooks: [task],
      leases: { tryAcquire: async () => held },
      log: { ...silentLogger, info },
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = runner.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stopping).toEqual({ unfinished: [task.name] });
    expect(info).toHaveBeenCalledExactlyOnceWith(
      { hook: task.name, lastSuccess: null, failures: 0, stuck: 1 },
      'recovery: state sampled',
    );
    batch.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(info).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('cancels a stalled pass and counts the failure without crediting a late return', async () => {
  vi.useFakeTimers();
  try {
    const task = hook('recover.deadline', 100);
    const batch = deferred<void>();
    task.run.mockReturnValueOnce(batch.promise);
    const held = lease();
    const info = vi.fn();
    const runner = createRecoveryRunner({
      db,
      hooks: [task],
      leases: { tryAcquire: async () => held },
      log: { ...silentLogger, info },
      passTimeoutMs: 25,
      jitter: () => 0,
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    const signal = task.run.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    expect(signal?.aborted).toBe(true);
    expect(info.mock.calls[0]?.[0]).toEqual({
      hook: task.name,
      lastSuccess: null,
      failures: 1,
      stuck: 1,
    });
    batch.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(info.mock.calls[1]?.[0]).toEqual({
      hook: task.name,
      lastSuccess: null,
      failures: 1,
      stuck: 0,
    });
    expect(await runner.stop()).toEqual({ unfinished: [] });
  } finally {
    vi.useRealTimers();
  }
});

describe('stuck recovery passes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['timeout', 'lease loss'] as const)(
    'repeats the stuck metric and stops scheduling after %s',
    async (cause) => {
      const task = hook('recover.stuck', 100);
      task.run.mockReturnValue(new Promise(() => {}));
      const other = hook('recover.other', 100);
      const held = lease();
      const info = vi.fn();
      const onStuck = vi.fn();
      const runner = createRecoveryRunner({
        db,
        hooks: [task, other],
        leases: { tryAcquire: async (name) => (name === task.name ? held : lease()) },
        log: { ...silentLogger, info },
        passTimeoutMs: 40,
        onStuck,
      });
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      if (cause === 'lease loss') held.loss.abort();
      else await vi.advanceTimersByTimeAsync(40);
      expect(task.run.mock.calls[0]?.[0].signal.aborted).toBe(true);
      const stuck = () =>
        info.mock.calls.filter(([fields]) => fields.hook === task.name && fields.stuck === 1);
      expect(stuck()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(stuck()).toHaveLength(2);
      expect(onStuck).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stuck()).toHaveLength(3);
      expect(onStuck).toHaveBeenCalledOnce();
      const passes = other.run.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(other.run).toHaveBeenCalledTimes(passes);
      expect(onStuck).toHaveBeenCalledOnce();
      expect(await runner.stop()).toEqual({ unfinished: [task.name] });
      expect(held.release).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['finishes', 'hangs'] as const)(
    'bounds lease release that %s after the hook returns late without restarting',
    async (release) => {
      const task = hook('recover.slow-release', 30_000);
      const work = deferred<void>();
      const cleanup = deferred<void>();
      task.run.mockReturnValue(work.promise);
      const held = lease();
      held.release.mockReturnValue(cleanup.promise);
      const onStuck = vi.fn();
      const runner = createRecoveryRunner({
        db,
        hooks: [task],
        leases: { tryAcquire: async () => held },
        log: silentLogger,
        passTimeoutMs: 40,
        onStuck,
      });
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      held.loss.abort();
      await vi.advanceTimersByTimeAsync(6_000);
      work.resolve();
      await vi.advanceTimersByTimeAsync(4_001);
      expect(held.release).toHaveBeenCalledOnce();
      expect(onStuck).not.toHaveBeenCalled();
      if (release === 'finishes') cleanup.resolve();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await runner.stop()).toEqual({ unfinished: [] });
      expect(onStuck).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('does not count a hanging release after a successful hook as a stuck pass', async () => {
    const held = lease();
    held.release.mockReturnValue(new Promise(() => {}));
    const onStuck = vi.fn();
    const info = vi.fn();
    const runner = createRecoveryRunner({
      db,
      hooks: [hook('recover.release', 30_000)],
      leases: { tryAcquire: async () => held },
      log: { ...silentLogger, info },
      passTimeoutMs: 40,
      onStuck,
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(info.mock.calls.every(([fields]) => fields.stuck === 0)).toBe(true);
    expect(onStuck).not.toHaveBeenCalled();
    expect(await runner.stop()).toEqual({ unfinished: [] });
  });

  it('does not request restart for failures or a slow hook that responds to cancellation', async () => {
    const task = hook();
    const onStuck = vi.fn();
    task.run.mockRejectedValueOnce(new Error('hook failed')).mockImplementationOnce(
      ({ signal }) =>
        new Promise<void>((resolve) =>
          signal.addEventListener(
            'abort',
            () => {
              setTimeout(resolve, 1_000);
            },
            { once: true },
          ),
        ),
    );
    const runner = createRecoveryRunner({
      db,
      hooks: [task],
      leases: { tryAcquire: async () => lease() },
      log: silentLogger,
      passTimeoutMs: 40,
      onStuck,
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(onStuck).not.toHaveBeenCalled();
    expect(task.run.mock.calls.length).toBeGreaterThan(2);
    expect(await runner.stop()).toEqual({ unfinished: [] });
  });
});

it('clears the pass deadline when shutdown gives up on a stuck hook', async () => {
  vi.useFakeTimers();
  try {
    const task = hook();
    task.run.mockReturnValue(new Promise(() => {}));
    const runner = createRecoveryRunner({
      db,
      hooks: [task],
      leases: { tryAcquire: async () => lease() },
      log: silentLogger,
      passTimeoutMs: 40_000,
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = runner.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await stopping).toEqual({ unfinished: [task.name] });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
