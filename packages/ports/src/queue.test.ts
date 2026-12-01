import { expect, it, vi } from 'vitest';
import { MemoryQueue } from './adapters/memory-queue.js';
import { decodeJob, MemoryDedupeStore } from './queue.js';

const ID = '01936f3e-7b1a-7c3d-8e4f-0123456789ab';

it('rejects an explicit malformed ID instead of treating it as a legacy delivery', () => {
  expect(
    decodeJob(JSON.stringify({ jobId: 42, name: 'notification.dispatch', payload: {} })),
  ).toBeUndefined();
  expect(decodeJob(JSON.stringify({ name: 'notification.dispatch', payload: {} }))).toBeDefined();
});

it('rejects a changed payload under an active queue key', async () => {
  const queue = new MemoryQueue();
  await queue.enqueue('notification.dispatch', { eventId: ID }, { dedupeKey: 'change' });
  await expect(
    queue.enqueue('notification.dispatch', { eventId: 'different' }, { dedupeKey: 'change' }),
  ).rejects.toThrow(/conflicting job key/);
});

it('prevents an expired owner from releasing its successor', async () => {
  let now = 0;
  const store = new MemoryDedupeStore(() => now);
  const prior = await store.claim('key', 1, 'digest');
  now = 1000;
  const next = await store.claim('key', 1, 'digest');
  expect(prior).toBeTruthy();
  expect(next).toBeTruthy();
  expect(prior).not.toBe(next);
  if (!prior) throw new Error('missing claim');
  await store.release('key', prior);
  expect(await store.claim('key', 1, 'digest')).toBe(false);
});

it('does not let a stale memory receipt remove a newer delivery', async () => {
  let now = 0;
  const time = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const queue = new MemoryQueue({ visibilityTimeoutMs: 10, pollIntervalMs: 1 });
  const consumers: { stop: () => void; done: Promise<void> }[] = [];
  function receive() {
    const stop = new AbortController();
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let attempt: number | undefined;
    const done = queue.consume(
      {
        'notification.dispatch': async (_payload, meta) => {
          attempt = meta.attempt;
          await held;
        },
      },
      stop.signal,
    );
    const consumer = {
      stop: () => {
        stop.abort();
        finish();
      },
      done,
      attempt: () => attempt,
    };
    consumers.push(consumer);
    return consumer;
  }

  try {
    await queue.enqueue('notification.dispatch', { eventId: ID });
    const prior = receive();
    expect(prior.attempt()).toBe(1);
    now = 10;
    const current = receive();
    expect(current.attempt()).toBe(2);
    prior.stop();
    await prior.done;
    now = 20;
    const next = receive();
    expect(next.attempt()).toBe(3);
  } finally {
    for (const consumer of consumers) consumer.stop();
    await Promise.all(consumers.map((consumer) => consumer.done));
    time.mockRestore();
  }
});
