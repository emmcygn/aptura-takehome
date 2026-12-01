import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { verifyUploadInWorker } from './verify-upload.js';

const { workers } = vi.hoisted(() => ({ workers: [] as TestWorker[] }));

class TestWorker extends EventEmitter {
  postMessage = vi.fn();
  terminate = vi.fn(async () => {
    this.emit('exit', 1);
    return 1;
  });
}

vi.mock('node:worker_threads', () => ({
  Worker: function () {
    const worker = new TestWorker();
    workers.push(worker);
    return worker;
  },
}));

const check = (signal = new AbortController().signal) =>
  verifyUploadInWorker(new Uint8Array([65]), 'text/plain', 1, signal).then(
    (result) => result,
    (error: unknown) => (error instanceof Error ? error.message : error),
  );
const unavailable = 'Document check unavailable';

beforeEach(() => {
  vi.useFakeTimers();
  workers.length = 0;
});
afterEach(() => {
  for (const worker of workers) worker.emit('exit', 1);
  vi.useRealTimers();
});

it('starts checking only after a slow worker is ready', async () => {
  const result = check();
  await vi.advanceTimersByTimeAsync(7_999);
  const worker = workers[0];
  expect(worker?.terminate).not.toHaveBeenCalled();
  expect(worker?.postMessage).not.toHaveBeenCalled();
  worker?.emit('message', 'ready');
  expect(worker?.postMessage).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_999);
  worker?.emit('message', 'valid');
  expect(await result).toBe('valid');
  expect(worker?.terminate).toHaveBeenCalledOnce();
});

it('closes a worker that never loads after its separate startup deadline', async () => {
  const result = check();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(workers[0]?.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(unavailable);
  expect(workers[0]?.terminate).toHaveBeenCalledOnce();
});

it('closes a ready worker that takes three seconds to check', async () => {
  const result = check();
  await vi.advanceTimersByTimeAsync(100);
  const worker = workers[0];
  worker?.emit('message', 'ready');
  await vi.advanceTimersByTimeAsync(2_999);
  expect(worker?.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(unavailable);
  expect(worker?.terminate).toHaveBeenCalledOnce();
});

it('bounds the FIFO queue and frees a slot only when the worker exits', async () => {
  const active = Array.from({ length: 4 }, () => check());
  await vi.advanceTimersByTimeAsync(0);
  const queued = Array.from({ length: 4 }, () => check());
  expect(await check()).toBe(unavailable);
  expect(workers).toHaveLength(4);
  const first = workers[0];
  first?.terminate.mockResolvedValueOnce(1);
  first?.emit('message', 'ready');
  first?.emit('message', 'valid');
  expect(await active[0]).toBe('valid');
  expect(workers).toHaveLength(4);
  first?.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(499);
  expect(workers).toHaveLength(5);
  workers[4]?.emit('message', 'ready');
  workers[4]?.emit('message', 'valid');
  expect(await queued[0]).toBe('valid');
  await vi.advanceTimersByTimeAsync(1);
  expect(await Promise.all(queued.slice(2))).toEqual([unavailable, unavailable]);
  expect(workers).toHaveLength(6);
});

it.each(['before enqueueing', 'in the queue', 'during startup', 'during checking'] as const)(
  'cancels %s',
  async (phase) => {
    const request = new AbortController();
    if (phase === 'before enqueueing') request.abort();
    if (phase === 'in the queue') for (let i = 0; i < 4; i++) void check();
    const settled = vi.fn();
    const result = check(request.signal).then(settled);
    await vi.advanceTimersByTimeAsync(0);
    if (phase !== 'before enqueueing') expect(settled).not.toHaveBeenCalled();
    if (phase === 'during checking') workers[0]?.emit('message', 'ready');
    request.abort();
    await result;
    expect(settled).toHaveBeenCalledExactlyOnceWith(unavailable);
    if (phase === 'before enqueueing') expect(workers).toHaveLength(0);
    else if (phase === 'in the queue') {
      expect(workers).toHaveLength(4);
      workers[0]?.emit('exit', 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(workers).toHaveLength(4);
    } else expect(workers[0]?.terminate).toHaveBeenCalledOnce();
  },
);
