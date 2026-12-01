import type { Db } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { silentLogger } from '../../testing/logger.js';
import { relayOnce } from './relay.js';

const eventId = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';
const later = '01936f3e-7b1a-7c3d-8e4f-0123456789ac';

it('waits for sibling sends when one settlement rejects', async () => {
  let release = (): void => undefined;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let didReject = (): void => undefined;
  const failed = new Promise<void>((resolve) => {
    didReject = resolve;
  });
  const failure = new Error('could not settle claim');
  const returning = vi
    .fn()
    .mockImplementationOnce(async () => {
      didReject();
      throw failure;
    })
    .mockResolvedValueOnce([{ id: later }]);
  const db = {
    execute: vi.fn().mockResolvedValue(
      [eventId, later].map((id) => ({
        id,
        job_name: 'notification.dispatch',
        payload: { eventId },
        attempts: 1,
      })),
    ),
    update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
  } as unknown as Db;
  const queue = {
    sendEnvelope: vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => blocked),
  };
  let finished = false;
  const result = relayOnce({ db, queue, log: silentLogger }).finally(() => {
    finished = true;
  });
  const rejected = expect(result).rejects.toBe(failure);
  await failed;
  // Drain promise microtasks through the next task without advancing a wall clock.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(finished).toBe(false);
  release();
  await rejected;
  expect(returning).toHaveBeenCalledTimes(2);
});
