import { addAbortListener } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { UPLOAD_LIMITS } from '@aptura/ports';
import type * as Esbuild from 'esbuild';
import { createLogger } from '../logger.js';
import type { UploadInspection } from './check-upload.js';

// build.mjs defines this flag so esbuild can remove its own runtime import.
declare const DOCUMENT_CHECK_BUILT: true;

const MAX_RUNNING = 4;
const MAX_WAITING = 4;
// A queued check waits for a worker to start and finish. On the 0.5 vCPU
// Fargate task that takes over 500 ms, so the fifth of 5 CV uploads at once
// timed out in the queue and got a 503 (swarm M4). The request deadline still
// bounds the wait.
const QUEUE_TIMEOUT_MS = 5_000;
const BUNDLE_TIMEOUT_MS = 4_000;
const STARTUP_TIMEOUT_MS = 8_000;
const CHECK_TIMEOUT_MS = 3_000;
// Cold source check: 5,000 + 4,000 + 8,000 + 3,000 = 20,000 ms.
// The request signal also covers work before and after inspection.
let running = 0;
const waiting = new Set<() => void>();
const unavailable = () => new Error('Document check unavailable');
const log = createLogger('api', process.stderr);

type FailureCode =
  | 'WORKER_START_FAILED'
  | 'WORKER_START_TIMEOUT'
  | 'WORKER_CHECK_TIMEOUT'
  | 'WORKER_CRASHED'
  | 'ERR_WORKER_OUT_OF_MEMORY'
  | 'WORKER_EXITED'
  | 'WORKER_POST_FAILED'
  | 'WORKER_INVALID_REPLY';

function logFailure(code: FailureCode): void {
  log.error({ code }, 'document check worker failed');
}

let sourceBundle: Promise<string> | undefined;

function prepareSourceBundle(load: () => Promise<typeof Esbuild>): Promise<string> {
  if (sourceBundle !== undefined) return sourceBundle;

  let context: Esbuild.BuildContext | undefined;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(unavailable());
      void context?.cancel().catch(() => {});
    }, BUNDLE_TIMEOUT_MS);
  });

  const build = async () => {
    const { context: createContext } = await load();
    if (expired) throw unavailable();
    context = await createContext({
      entryPoints: [fileURLToPath(new URL('./verify-upload-worker.ts', import.meta.url))],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node22',
      write: false,
      logLevel: 'silent',
    });
    try {
      if (expired) throw unavailable();
      const { outputFiles } = await context.rebuild();
      const output = outputFiles?.[0];
      if (output === undefined) throw unavailable();
      return output.text;
    } finally {
      await context.dispose();
    }
  };

  sourceBundle = Promise.race([build(), deadline])
    .catch(() => {
      sourceBundle = undefined;
      log.error(
        { code: expired ? 'SOURCE_BUNDLE_TIMEOUT' : 'SOURCE_BUNDLE_FAILED', requestId: undefined },
        'document check source bundle failed',
      );
      throw unavailable();
    })
    .finally(() => clearTimeout(timer));
  return sourceBundle;
}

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
    let entry: string | URL = new URL('./verify-upload-worker.js', import.meta.url);
    if (
      typeof DOCUMENT_CHECK_BUILT === 'undefined' &&
      import.meta.url.endsWith('.ts') &&
      !signal.aborted
    ) {
      entry = await new Promise<string>((resolve, reject) => {
        const abort = addAbortListener(signal, () => reject(unavailable()));
        void prepareSourceBundle(() => import('esbuild'))
          .then(resolve, reject)
          .finally(() => abort[Symbol.dispose]());
      });
    }
    if (signal.aborted) throw unavailable();
    try {
      worker = new Worker(entry, {
        eval: typeof entry === 'string',
        env: {},
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: 64,
          maxYoungGenerationSizeMb: 16,
          stackSizeMb: 2,
        },
      });
    } catch (error) {
      logFailure('WORKER_START_FAILED');
      throw error;
    }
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
    const stop = (result?: UploadInspection, code?: FailureCode) => {
      if (!settle(result)) return;
      void worker.terminate().catch(() => {});
      if (code !== undefined) logFailure(code);
    };
    const abort = addAbortListener(signal, () => stop());
    let timer = setTimeout(() => stop(undefined, 'WORKER_START_TIMEOUT'), STARTUP_TIMEOUT_MS);
    worker.on('error', (error: unknown) => {
      const outOfMemory =
        error instanceof Error && 'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY';
      stop(undefined, outOfMemory ? 'ERR_WORKER_OUT_OF_MEMORY' : 'WORKER_CRASHED');
    });
    worker.once('exit', () => {
      const exitedEarly = settle();
      releaseSlot();
      if (exitedEarly) logFailure('WORKER_EXITED');
    });
    worker.on('message', (message: unknown) => {
      if (finished) return;
      if (!ready && message === 'ready') {
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => stop(undefined, 'WORKER_CHECK_TIMEOUT'), CHECK_TIMEOUT_MS);
        try {
          // The caller still needs its own snapshot for the checked PUT.
          const snapshot = new Uint8Array(bytes);
          worker.postMessage({ bytes: snapshot, contentType, size }, [snapshot.buffer]);
        } catch {
          stop(undefined, 'WORKER_POST_FAILED');
        }
      } else if (
        ready &&
        (message === 'valid' || message === 'invalid' || message === 'encrypted_pdf')
      ) {
        stop(message);
      } else stop(undefined, 'WORKER_INVALID_REPLY');
    });
  });
}
