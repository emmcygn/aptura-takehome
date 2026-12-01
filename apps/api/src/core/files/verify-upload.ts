import { addAbortListener } from 'node:events';
import { Worker } from 'node:worker_threads';
import { UPLOAD_LIMITS } from '@aptura/ports';
import type { UploadInspection } from './check-upload.js';

const MAX_RUNNING = 4;
const CHECK_TIMEOUT_MS = 3_000;
let running = 0;

export async function verifyUploadInWorker(
  bytes: Uint8Array,
  contentType: string,
  size: number,
  signal: AbortSignal,
): Promise<UploadInspection> {
  if (size !== bytes.byteLength || size < 1 || size > UPLOAD_LIMITS['staging/cv/'].maxBytes)
    return 'invalid';
  const unavailable = () => new Error('Document check unavailable');
  if (signal.aborted || running >= MAX_RUNNING) throw unavailable();

  const source = import.meta.url.endsWith('.ts');
  const entry = source
    ? new URL('./verify-upload-worker.ts', import.meta.url)
    : new URL('./verify-upload-worker.js', import.meta.url);
  // The caller still needs its own snapshot for the checked PUT.
  const snapshot = new Uint8Array(bytes);
  const worker = new Worker(entry, {
    env: {},
    execArgv: source ? ['--import', 'tsx'] : [],
    workerData: { bytes: snapshot, contentType, size },
    transferList: [snapshot.buffer],
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
  });
  running++;
  worker.once('exit', () => {
    running--;
  });
  return new Promise<UploadInspection>((resolve, reject) => {
    const stop = () => {
      reject(unavailable());
      void worker.terminate();
    };
    const abort = addAbortListener(signal, stop);
    const timer = setTimeout(stop, CHECK_TIMEOUT_MS);
    worker.on('error', () => reject(unavailable()));
    worker.once('exit', () => {
      clearTimeout(timer);
      abort[Symbol.dispose]();
      reject(unavailable());
    });
    worker.once('message', (result: unknown) => {
      if (result === 'valid' || result === 'invalid' || result === 'encrypted_pdf') resolve(result);
      else stop();
    });
  });
}
