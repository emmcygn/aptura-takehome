import type { Db } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { silentLogger } from '../../testing/logger.js';
import { monitorOutbox, relayOnce, runRelay } from './relay.js';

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

it.each(['claim', 'settlement', 'monitor'] as const)(
  'fails the worker deadline when %s stops replying, even during shutdown',
  async (phase) => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let reply!: (rows: unknown[]) => void;
    const stuck = new Promise<unknown[]>((resolve) => {
      reply = resolve;
    });
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const hold = () => {
      start();
      return stuck;
    };
    const db = {
      execute:
        phase === 'settlement'
          ? () =>
              Promise.resolve([
                {
                  id: eventId,
                  job_name: 'notification.dispatch',
                  payload: { eventId },
                  attempts: 1,
                },
              ])
          : hold,
      update: () => ({ set: () => ({ where: () => ({ returning: hold }) }) }),
    } as unknown as Db;
    const deps = {
      db,
      log: silentLogger,
      queue: { sendEnvelope: vi.fn().mockResolvedValue(undefined) },
      deadlineMs: 100,
    };
    const running =
      phase === 'monitor' ? monitorOutbox(deps, stop.signal) : runRelay(deps, stop.signal);
    const failed = vi.fn();
    const completed = running.catch(failed);
    try {
      await started;
      stop.abort();
      await vi.advanceTimersByTimeAsync(101);
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ name: 'WorkerDeadlineError' }));
    } finally {
      reply(
        phase === 'claim'
          ? [
              {
                id: eventId,
                job_name: 'notification.dispatch',
                payload: { eventId },
                attempts: 1,
              },
            ]
          : [],
      );
      await completed;
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
    expect(deps.queue.sendEnvelope).toHaveBeenCalledTimes(phase === 'settlement' ? 1 : 0);
  },
);

it('samples committed quarantine and overdue delivery after a lost settlement reply', async () => {
  let quarantined = false;
  const relayDb = {
    execute: () =>
      Promise.resolve([{ id: eventId, job_name: 'unknown', payload: {}, attempts: 1 }]),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => {
            quarantined = true;
            throw new Error('reply lost');
          },
        }),
      }),
    }),
  } as unknown as Db;
  await expect(
    relayOnce({
      db: relayDb,
      log: silentLogger,
      queue: { sendEnvelope: vi.fn() },
    }),
  ).rejects.toThrow('reply lost');
  const stop = new AbortController();
  const info = vi.fn();
  const monitorDb = {
    execute: async () => {
      stop.abort();
      return [
        {
          oldest_unsent_seconds: '301',
          quarantined_count: quarantined ? '1' : '0',
          expired_sent_count: '2',
        },
      ];
    },
  } as unknown as Db;
  await monitorOutbox({ db: monitorDb, log: { ...silentLogger, info } }, stop.signal);
  expect(info).toHaveBeenCalledWith(
    {
      heartbeat: 1,
      oldestUnsentSeconds: 301,
      quarantinedCount: 1,
      expiredSentCount: 2,
    },
    'outbox: state sampled',
  );
});
