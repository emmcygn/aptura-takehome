import type { Db, Tx } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { createErasure, eraseExpert } from './erasure-hooks.js';

const expertId = '018fc1b0-7c01-71d0-8000-000000000001';

it.each([
  ['a first erasure', expertId, { actorUserId: null }],
  [
    'a signed-evidence release',
    expertId,
    { actorUserId: null, keepSignedContracts: false, approvedSignedContractIds: [expertId] },
  ],
  [
    'invalid approval input',
    expertId,
    {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: ['private value'],
    },
  ],
  ['an invalid expert ID', 'private value', { actorUserId: null }],
] as const)(
  'refuses %s, and a repeat, before using the database, hooks or jobs',
  async (_name, id, options) => {
    const outbox = await import('./jobs/outbox.js');
    const moduleHooks = await import('./module-hooks.js');
    const enqueue = vi.spyOn(outbox, 'enqueueInTx').mockResolvedValue(expertId);
    const validate = vi.spyOn(moduleHooks, 'validateModuleHooks');
    const hook = {
      name: 'test.refusal',
      discoverUsers: vi.fn<() => Promise<Record<string, never>>>().mockResolvedValue({}),
      beforeErase: vi.fn<() => Promise<void>>().mockResolvedValue(),
      run: vi.fn<() => Promise<void>>().mockResolvedValue(),
    };
    moduleHooks.erasureHooks.push(hook);
    const used = vi.fn();
    const db = new Proxy({} as Db, {
      get(_target, property) {
        used(property);
        throw new Error('The database was used');
      },
    });
    try {
      for (let call = 0; call < 2; call += 1) {
        await expect(eraseExpert(db, id, options)).rejects.toThrow(
          new Error('Erasure is not available in this version'),
        );
      }
      expect(used).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
      for (const step of [hook.discoverUsers, hook.beforeErase, hook.run]) {
        expect(step).not.toHaveBeenCalled();
      }
    } finally {
      moduleHooks.erasureHooks.splice(moduleHooks.erasureHooks.indexOf(hook), 1);
      validate.mockRestore();
      enqueue.mockRestore();
    }
  },
);

it('rejects unsafe approval input before starting a transaction', async () => {
  const transaction = vi.fn();
  await expect(
    createErasure([])({ transaction } as unknown as Db, expertId, {
      actorUserId: null,
      keepSignedContracts: false,
      approvedSignedContractIds: ['private value'],
    }),
  ).rejects.toThrow('Invalid erasure request');
  expect(transaction).not.toHaveBeenCalled();
});

it('deduplicates opaque cleanup IDs within one erasure queue and scopes keys to that queue', async () => {
  const { erasureCleanupQueue } = await import('./erasure-cleanup.js');
  const outbox = await import('./jobs/outbox.js');
  const enqueue = vi.spyOn(outbox, 'enqueueInTx').mockResolvedValue(expertId);
  try {
    const tx = {} as Tx;
    const first = erasureCleanupQueue(tx);
    const second = erasureCleanupQueue(tx);
    for (const queue of [first, first, second])
      queue.enqueue('notification.dispatch', { eventId: expertId });
    await first.flush();
    await first.flush();
    await second.flush();
    const keys = enqueue.mock.calls.map((call) => call[3]?.dedupeKey);
    expect(keys).toHaveLength(5);
    expect(new Set(keys.slice(0, 4)).size).toBe(1);
    expect(keys[4]).not.toBe(keys[0]);
  } finally {
    enqueue.mockRestore();
  }
});

it('rejects multiple beforeErase hooks during registration', () => {
  const beforeErase = vi.fn<() => Promise<void>>();
  const hooks = ['test.first', 'test.second'].map((name) => ({
    name,
    beforeErase,
    run: beforeErase,
  }));
  expect(() => createErasure(hooks)).toThrow('Only one erasure hook may define beforeErase');
  expect(beforeErase).not.toHaveBeenCalled();
});

it('accepts erasure hooks without a beforeErase step', () => {
  expect(() => createErasure([{ name: 'test.cleanup', run: async () => {} }])).not.toThrow();
});
