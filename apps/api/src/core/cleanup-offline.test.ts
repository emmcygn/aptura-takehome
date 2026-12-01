import { createDb, type Db } from '@aptura/db';
import { MemoryBlobStore } from '@aptura/ports';
import { expect, it, vi } from 'vitest';
import { silentLogger } from '../testing/logger.js';
import { runCleanup, runObjectCleanup } from './cleanup.js';

it('yields a busy cleanup pass before its emergency deadline without starting a late batch', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const signal = new AbortController();
  const fullBatch = Array.from({ length: 1_000 }, () => ({ deleted: 1 }));
  const batch = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(fullBatch), 2_000)));
  const log = { ...silentLogger, info: vi.fn(() => signal.abort()) };
  const run = runCleanup({ db: { execute: batch } as unknown as Db, log }, signal.signal).catch(
    (error: unknown) => error,
  );
  try {
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await run).toBeUndefined();
    expect(batch).toHaveBeenCalledTimes(38);
    expect(log.info).toHaveBeenCalledOnce();
  } finally {
    signal.abort();
    vi.useRealTimers();
  }
});

it('runs one fake PDF batch and one upload batch before sleeping and stops on shutdown', async () => {
  const stop = new AbortController();
  const execute = vi.fn().mockResolvedValue([]);
  const db: Db = Object.assign(createDb('postgres://unit:unit@localhost/unit'), { execute });
  const log = silentLogger;
  const blob = new MemoryBlobStore();
  const cleanup = runObjectCleanup({ db, log, blob }, stop.signal);

  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  } finally {
    stop.abort();
    await cleanup;
    await db.$client.end();
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

it('cancels an in-flight object probe on shutdown without starting the next batch', async () => {
  const stop = new AbortController();
  const execute = vi.fn().mockResolvedValue([
    {
      storage_key: 'document/contracts/test.pdf',
      retry_delete: true,
      cleanup_token: 'test-token',
    },
  ]);
  const db: Db = Object.assign(createDb('postgres://unit:unit@localhost/unit'), { execute });
  const blob = {
    head: vi.fn(
      (_key: string, signal?: AbortSignal) =>
        new Promise<undefined>((_resolve, reject) => {
          const abort = signal ?? stop.signal;
          abort.addEventListener('abort', () => reject(abort.reason), { once: true });
        }),
    ),
    delete: vi.fn(),
  };
  const cleanup = runObjectCleanup({ db, blob, log: silentLogger }, stop.signal);
  try {
    await vi.waitFor(() => expect(blob.head).toHaveBeenCalledOnce());
    const [, probeSignal] = blob.head.mock.calls[0] ?? [];
    expect(probeSignal).toBeInstanceOf(AbortSignal);
    stop.abort();
    await cleanup;
    expect(probeSignal?.aborted).toBe(true);
    expect(blob.delete).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    stop.abort();
    await cleanup;
    await db.$client.end();
  }
});
