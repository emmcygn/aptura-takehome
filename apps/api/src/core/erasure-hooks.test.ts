import type { Db } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { eraseExpert } from './erasure-hooks.js';

const expertId = '018fc1b0-7c01-71d0-8000-000000000001';

it('rejects unsafe approval input before starting a transaction', async () => {
  const transaction = vi.fn();
  await expect(
    eraseExpert({ transaction } as unknown as Db, expertId, {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: ['private value'],
    }),
  ).rejects.toThrow('Invalid erasure request');
  expect(transaction).not.toHaveBeenCalled();
});
