import type { Db } from '@aptura/db';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { postgresRecoveryLeases } from './postgres.js';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

it('ignores a renewal reply that arrives after the pass releases its token', async () => {
  const name = 'test.renewal';
  const token = '018fc1b0-7c01-71d0-8000-000000000001';
  let wake!: () => void;
  let reply!: (rows: unknown[]) => void;
  vi.mocked(sleep).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      wake = resolve;
    }),
  );
  const execute = vi
    .fn()
    .mockResolvedValueOnce([{ name, token }])
    .mockReturnValueOnce(
      new Promise<unknown[]>((resolve) => {
        reply = resolve;
      }),
    )
    .mockResolvedValueOnce([{ name }]);
  const db = { execute } as unknown as Db;
  const lease = await postgresRecoveryLeases(db).tryAcquire(name, new AbortController().signal);
  if (lease === null) throw new Error('Missing recovery lease');
  wake();
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(await lease.release()).toBe(true);
  } finally {
    reply([]);
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(lease.lost.aborted).toBe(false);
});
