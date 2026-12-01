import { createDb, RecoveryLeaseLostError, type Db, type Tx } from '@aptura/db';
import { MemoryBlobStore } from '@aptura/ports';
import { expect, it, vi } from 'vitest';
import { silentLogger } from '../testing/logger.js';
import {
  cleanUpFakePdfs,
  OBJECT_CLEANUP_SCHEDULE,
  objectCleanupRun,
  runCleanup,
} from './cleanup.js';
import * as fakeStore from './fake-providers/store.js';
import type { RecoveryFence } from './recovery/fence.js';
import { createRecoveryRunner } from './recovery/runner.js';

function objectCleanup(db: Db, blob: Pick<MemoryBlobStore, 'head' | 'delete'>) {
  return createRecoveryRunner({
    db,
    log: silentLogger,
    hooks: [{ ...OBJECT_CLEANUP_SCHEDULE, run: objectCleanupRun(blob) }],
    leases: {
      tryAcquire: async () => ({
        release: async () => true,
        lost: new AbortController().signal,
        fence: { write: (work) => work(db as unknown as Tx) },
      }),
    },
  });
}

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
  const execute = vi.fn().mockResolvedValue([]);
  const db: Db = Object.assign(createDb('postgres://unit:unit@localhost/unit'), { execute });
  const blob = new MemoryBlobStore();
  const cleanup = objectCleanup(db, blob);
  cleanup.start();

  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  } finally {
    await cleanup.stop();
    await db.$client.end();
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

it('cancels an in-flight object probe on shutdown without starting the next batch', async () => {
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
          if (signal === undefined) throw new Error('Missing cancellation signal');
          const abort = signal;
          abort.addEventListener('abort', () => reject(abort.reason), { once: true });
        }),
    ),
    delete: vi.fn(),
  };
  const cleanup = objectCleanup(db, blob);
  cleanup.start();
  try {
    await vi.waitFor(() => expect(blob.head).toHaveBeenCalledOnce());
    const [, probeSignal] = blob.head.mock.calls[0] ?? [];
    expect(probeSignal).toBeInstanceOf(AbortSignal);
    await cleanup.stop();
    expect(probeSignal?.aborted).toBe(true);
    expect(blob.delete).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await cleanup.stop();
    await db.$client.end();
  }
});

it.each([
  'success',
  'storage failure',
  'lost at claim',
  'lost at extension',
  'lost at successful finish',
  'lost at failed finish',
] as const)(
  'routes fake PDF claims, extensions and finishes through the fence: %s',
  async (mode) => {
    const key = 'document/contracts/test.pdf';
    const token = 'test-token';
    const execute = vi
      .fn()
      .mockResolvedValue([{ storage_key: key, cleanup_token: token, retry_delete: false }]);
    const updateThroughDb = vi.fn(() => {
      throw new Error('Unexpected direct database write');
    });
    const db = { execute: updateThroughDb } as unknown as Db;
    const tx = { execute } as unknown as Tx;
    const extend = vi.spyOn(fakeStore, 'extendPdfArtifactClaim').mockResolvedValue(true);
    const finish = vi.spyOn(fakeStore, 'finishPdfArtifactClaim').mockResolvedValue();
    const storageError = new Error('Storage failed');
    const lost = new RecoveryLeaseLostError();
    const storageFails = mode === 'storage failure' || mode === 'lost at failed finish';
    const failOn =
      mode === 'lost at claim'
        ? 1
        : mode === 'lost at extension'
          ? 2
          : mode === 'lost at successful finish' || mode === 'lost at failed finish'
            ? 3
            : undefined;
    const blob = {
      head: vi.fn().mockResolvedValue({}),
      delete: storageFails
        ? vi.fn().mockRejectedValue(storageError)
        : vi.fn().mockResolvedValue(undefined),
    };
    let writes = 0;
    const fence: RecoveryFence = {
      async write(work) {
        writes += 1;
        if (writes === failOn) throw lost;
        return work(tx);
      },
    };

    try {
      const result = cleanUpFakePdfs(db, blob, new AbortController().signal, fence);
      if (failOn !== undefined) await expect(result).rejects.toBe(lost);
      else if (storageFails) await expect(result).rejects.toBe(storageError);
      else await expect(result).resolves.toBe(1);

      const claim = { key, token, unknownPut: false };
      expect(writes).toBe(failOn ?? 3);
      expect(updateThroughDb).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(failOn === 1 ? 0 : 1);
      expect(blob.head).toHaveBeenCalledTimes(failOn === 1 ? 0 : 1);
      expect(extend.mock.calls).toEqual(failOn === 1 || failOn === 2 ? [] : [[tx, claim]]);
      expect(blob.delete).toHaveBeenCalledTimes(failOn === 1 || failOn === 2 ? 0 : 1);
      expect(finish.mock.calls).toEqual(failOn === undefined ? [[tx, claim, !storageFails]] : []);
    } finally {
      extend.mockRestore();
      finish.mockRestore();
    }
  },
);
