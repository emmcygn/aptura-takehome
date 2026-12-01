import type { Db } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { retryableTransaction } from './transaction.js';

it('starts every attempt explicitly at READ COMMITTED', async () => {
  const transaction = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error('retry'), { name: 'PostgresError', code: '40001' }),
    )
    .mockResolvedValueOnce('committed');
  const work = vi.fn();
  const db = { transaction } as unknown as Db;
  await expect(retryableTransaction(db, work)).resolves.toBe('committed');
  expect(transaction.mock.calls).toEqual([
    [work, { isolationLevel: 'read committed' }],
    [work, { isolationLevel: 'read committed' }],
  ]);
});
