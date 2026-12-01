import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import { UPLOAD_LIMITS } from '@aptura/ports';
import type { UploadInspection } from './check-upload.js';

const MAX_RUNNING = 4;
const MAX_WAITING = 4;
const QUEUE_TIMEOUT_MS = 500;
const STARTUP_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 3_000;
// 500 + 8,000 + 3,000 = 11,500 ms, within the 20,000 ms request deadline.
// The request signal also covers work before and after inspection.
let running = 0;
const waiting = new Set<() => void>();
const unavailable = () => new Error('Document check unavailable');

function releaseSlot(): void {
  running--;
  waiting.values().next().value?.();
}

function reserveSlot(signal: AbortSignal): Promise<void> | undefined {
  if (signal.aborted) throw unavailable();
  if (running < MAX_RUNNING) {
    running++;
    return;
  }
  if (waiting.size >= MAX_WAITING) throw unavailable();
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      cleanUp();
      running++;
      resolve();
    };
    const stop = () => {
      cleanUp();
      reject(unavailable());
    };
    const abort = addAbortListener(signal, stop);
    const timeout = setTimeout(stop, QUEUE_TIMEOUT_MS);
    const cleanUp = () => {
      waiting.delete(start);
      abort[Symbol.dispose]();
      clearTimeout(timeout);
    };
    waiting.add(start);
  });
}

export async function verifyUploadInWorker(
  bytes: Uint8Array,
  contentType: string,
  size: number,
  signal: AbortSignal,
): Promise<UploadInspection> {
  if (size !== bytes.byteLength || size < 1 || size > UPLOAD_LIMITS['staging/cv/'].maxBytes)
    return 'invalid';

  const slot = reserveSlot(signal);
  if (slot !== undefined) await slot;
  let worker: Worker;
  try {
    if (signal.aborted) throw unavailable();
    const source = import.meta.url.endsWith('.ts');
    const entry = source
      ? new URL('./verify-upload-worker.ts', import.meta.url)
      : new URL('./verify-upload-worker.js', import.meta.url);
    worker = new Worker(entry, {
      env: {},
      execArgv: source ? ['--import', 'tsx'] : [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
    });
  } catch {
    releaseSlot();
    throw unavailable();
  }

  return new Promise<UploadInspection>((resolve, reject) => {
    let ready = false;
    let finished = false;
    const settle = (result?: UploadInspection) => {
      if (finished) return false;
      finished = true;
      clearTimeout(timer);
      abort[Symbol.dispose]();
      if (result === undefined) reject(unavailable());
      else resolve(result);
      return true;
    };
    const stop = (result?: UploadInspection) => {
      if (settle(result)) void worker.terminate().catch(() => {});
    };
    const abort = addAbortListener(signal, () => stop());
    let timer = setTimeout(stop, STARTUP_TIMEOUT_MS);
    worker.on('error', () => stop());
    worker.once('exit', () => {
      settle();
      releaseSlot();
    });
    worker.on('message', (message: unknown) => {
      if (finished) return;
      if (!ready && message === 'ready') {
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(stop, CHECK_TIMEOUT_MS);
        try {
          // The caller still needs its own snapshot for the checked PUT.
          const snapshot = new Uint8Array(bytes);
          worker.postMessage({ bytes: snapshot, contentType, size }, [snapshot.buffer]);
        } catch {
          stop();
        }
      } else if (
        ready &&
        (message === 'valid' || message === 'invalid' || message === 'encrypted_pdf')
      ) {
        stop(message);
      } else stop();
    });
  });
}
