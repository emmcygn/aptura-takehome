import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { createLogger as createAppLogger } from '../logger.js';
import type { runWithRequestId } from '../request-context.js';
import type { verifyUploadInWorker as verifyUpload } from './verify-upload.js';

let verifyUploadInWorker: typeof verifyUpload;

const { workers, context, rebuild, cancel, dispose, logError, start, requestContext } = vi.hoisted(
  () => ({
    workers: [] as TestWorker[],
    context: vi.fn(),
    rebuild: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(),
    logError: vi.fn(),
    start: vi.fn(),
    requestContext: {} as { run?: typeof runWithRequestId },
  }),
);

vi.mock('esbuild', () => ({ context }));
vi.mock('../logger.js', async (importOriginal) => {
  const { createLogger } = await importOriginal<{ createLogger: typeof createAppLogger }>();
  requestContext.run = (await import('../request-context.js')).runWithRequestId;
  return {
    createLogger: () =>
      createLogger('api', {
        write(line: string) {
          const { code, msg, requestId } = JSON.parse(line) as {
            code: string;
            msg: string;
            requestId?: string;
          };
          logError({ code }, msg, ...(requestId === undefined ? [] : [requestId]));
        },
      }),
  };
});

class TestWorker extends EventEmitter {
  postMessage = vi.fn();
  terminate = vi.fn(async () => {
    this.emit('exit', 1);
    return 1;
  });
}

vi.mock('node:worker_threads', () => ({
  Worker: function (entry: string | URL, options: unknown) {
    start(entry, options);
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

beforeEach(async () => {
  vi.useFakeTimers();
  workers.length = 0;
  start.mockReset();
  logError.mockClear();
  rebuild.mockReset().mockResolvedValue({ outputFiles: [{ text: '// worker bundle' }] });
  context.mockReset().mockResolvedValue({ rebuild, cancel, dispose });
  cancel.mockReset().mockResolvedValue(undefined);
  dispose.mockReset().mockResolvedValue(undefined);
  vi.resetModules();
  ({ verifyUploadInWorker } = await import('./verify-upload.js'));
});
afterEach(() => {
  for (const worker of workers) worker.emit('exit', 1);
  vi.useRealTimers();
});

function finishWorkers(): void {
  for (const worker of workers) {
    worker.emit('message', 'ready');
    worker.emit('message', 'valid');
  }
}

it('shares the first bundle across concurrent checks and reuses it for later uploads', async () => {
  let finishBundle: (() => void) | undefined;
  rebuild.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishBundle = () => resolve({ outputFiles: [{ text: '// worker bundle' }] });
      }),
  );
  const results = Array.from({ length: 4 }, () => check());
  await vi.advanceTimersByTimeAsync(0);
  expect(rebuild).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  finishBundle?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenCalledTimes(4);
  expect(start).toHaveBeenCalledWith(
    '// worker bundle',
    expect.objectContaining({ eval: true, env: {}, execArgv: [] }),
  );
  finishWorkers();
  expect(await Promise.all(results)).toEqual(['valid', 'valid', 'valid', 'valid']);
  const later = check();
  await vi.advanceTimersByTimeAsync(0);
  finishWorkers();
  expect(await later).toBe('valid');
  expect(rebuild).toHaveBeenCalledOnce();
});

it('retries a failed source bundle on the next upload', async () => {
  rebuild.mockRejectedValueOnce(new Error('private build path'));
  const first = check();
  await vi.advanceTimersByTimeAsync(0);
  expect(start).not.toHaveBeenCalled();
  expect(await first).toBe(unavailable);
  expect(logError).toHaveBeenCalledExactlyOnceWith(
    { code: 'SOURCE_BUNDLE_FAILED' },
    'document check source bundle failed',
  );

  const retry = check();
  await vi.advanceTimersByTimeAsync(0);
  finishWorkers();
  expect(await retry).toBe('valid');
  expect(rebuild).toHaveBeenCalledTimes(2);
});

it('bounds a stalled bundle separately, and lets each upload cancel its wait', async () => {
  rebuild.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        cancel.mockImplementationOnce(async () => reject(new Error('Build cancelled')));
      }),
  );
  const runWithRequestId = requestContext.run;
  if (runWithRequestId === undefined) throw new Error('Missing request context');
  const request = new AbortController();
  const aborted = runWithRequestId('first-upload', () => check(request.signal));
  const waiting = runWithRequestId('second-upload', () => check());
  await vi.advanceTimersByTimeAsync(1);
  expect(rebuild).toHaveBeenCalledOnce();
  request.abort();
  expect(await aborted).toBe(unavailable);
  expect(cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_998);
  expect(cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await waiting).toBe(unavailable);
  expect(cancel).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(logError).toHaveBeenCalledExactlyOnceWith(
    { code: 'SOURCE_BUNDLE_TIMEOUT' },
    'document check source bundle failed',
  );
  const retry = check();
  await vi.advanceTimersByTimeAsync(0);
  finishWorkers();
  expect(await retry).toBe('valid');
});

it.each([
  ['constructor', 'WORKER_START_FAILED'],
  ['error', 'ERR_WORKER_OUT_OF_MEMORY'],
  ['exit', 'WORKER_EXITED'],
] as const)('logs only a safe code when the worker fails via %s', async (phase, code) => {
  if (phase === 'constructor') {
    start.mockImplementationOnce(() => {
      throw new Error('private filename and path');
    });
  }
  const result = check();
  await vi.advanceTimersByTimeAsync(0);
  if (phase === 'error') {
    workers[0]?.emit(
      'error',
      Object.assign(new Error('private file contents and path'), {
        code: 'ERR_WORKER_OUT_OF_MEMORY',
      }),
    );
  }
  if (phase === 'exit') workers[0]?.emit('exit', 1);
  expect(await result).toBe(unavailable);
  expect(logError).toHaveBeenCalledExactlyOnceWith({ code }, 'document check worker failed');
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
  expect(logError).toHaveBeenCalledExactlyOnceWith(
    { code: 'WORKER_START_TIMEOUT' },
    'document check worker failed',
  );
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
  // Swarm M4: a slot that frees seconds later still serves the queued upload.
  await vi.advanceTimersByTimeAsync(4_999);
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
