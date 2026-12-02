import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { coverageSchema, EXTRACT_FAILURES, type ExtractResult } from '../../../talent/types.js';
import { CV_EXTRACT_QUEUE, CV_LIMITS } from './limits.js';

const replySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    text: z.string().min(1).max(CV_LIMITS.chars),
    truncated: z.literal(false),
    coverage: coverageSchema,
  }),
  z.strictObject({ ok: z.literal(false), code: z.enum(EXTRACT_FAILURES) }),
]);

/**
 * Reading few files at a time limits how much memory bad files can use
 * together. Others wait their turn in a short queue, first come first served.
 */
let running = 0;
const waiting: (() => void)[] = [];

/** Waits for a turn, or throws `ExtractBusyError` if the queue is full or the wait is too long. */
async function takeTurn(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (running < CV_EXTRACT_QUEUE.running && waiting.length === 0) {
    running += 1;
    return;
  }
  if (waiting.length >= CV_EXTRACT_QUEUE.waiting) throw new ExtractBusyError();
  await new Promise<void>((resolve, reject) => {
    const give = () => {
      cleanup();
      // The slot is handed over: `running` stays the same.
      resolve();
    };
    const giveUp = () => {
      cleanup();
      const index = waiting.indexOf(give);
      if (index !== -1) waiting.splice(index, 1);
      reject(new ExtractBusyError());
    };
    const timer = setTimeout(giveUp, CV_EXTRACT_QUEUE.waitMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', giveUp);
    };
    signal.addEventListener('abort', giveUp, { once: true });
    waiting.push(give);
  });
}

function endTurn(): void {
  const next = waiting.shift();
  if (next !== undefined) next();
  else running -= 1;
}

/** How many files are being read and waiting right now (for tests and logs). */
export function extractQueueDepth(): { running: number; waiting: number } {
  return { running, waiting: waiting.length };
}

/** How long a thread started from TypeScript source may take to be ready (tests only). */
const SOURCE_START_MS = 60_000;

/** Try again later. This says nothing about the file. */
export class ExtractBusyError extends Error {
  constructor() {
    super('CV extraction is busy');
    this.name = 'ExtractBusyError';
  }
}

/**
 * Reads a CV's text in a separate thread, which is stopped when it runs out of
 * time.
 *
 * REVIEW BEFORE HOSTING: the limits below cover the thread's JavaScript heap
 * and how long it runs. They don't cover memory outside the heap, such as the
 * buffers pdf.js unpacks streams into, or the CPU time it uses before it's
 * stopped. A thread isn't a security sandbox either. The checks on file size,
 * pages and text reduce the risk, but a bad file could still crash the worker.
 */
export async function extractCvText(
  bytes: Uint8Array,
  contentType: string,
  signal: AbortSignal,
): Promise<ExtractResult> {
  if (contentType !== 'application/pdf' && contentType !== 'text/plain') {
    return { ok: false, code: 'type_mismatch' };
  }
  if (bytes.byteLength > CV_LIMITS.bytes) return { ok: false, code: 'too_large' };
  await takeTurn(signal);
  try {
    // Cancelled while it waited: it never started on the file.
    if (signal.aborted) throw new ExtractBusyError();
    return await runThread(bytes, contentType, signal);
  } finally {
    endTurn();
  }
}

async function runThread(
  bytes: Uint8Array,
  contentType: string,
  signal: AbortSignal,
): Promise<ExtractResult> {
  const isSource = import.meta.url.endsWith('.ts');
  const worker = new Worker(
    new URL(isSource ? './extract-worker.ts' : './extract-worker.js', import.meta.url),
    {
      // It never gets our environment, so it can't read a key or a database URL.
      env: {},
      execArgv: isSource ? ['--import', new URL('./load-tsx.mjs', import.meta.url).href] : [],
      // pdf.js can print warnings about a file. Don't let them reach our logs.
      stdout: true,
      stderr: true,
      resourceLimits: {
        maxOldGenerationSizeMb: 128,
        maxYoungGenerationSizeMb: 32,
        stackSizeMb: 4,
      },
    },
  );
  worker.stdout.resume();
  worker.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<ExtractResult>((resolve, reject) => {
      // Anything that goes wrong while it reads the file counts as a file problem.
      let started = false;
      const stop = () => {
        if (started) resolve({ ok: false, code: 'timeout' });
        else reject(new ExtractBusyError());
      };
      const crash = () => {
        if (started) resolve({ ok: false, code: 'corrupt' });
        else reject(new ExtractBusyError());
      };
      onAbort = stop;
      signal.addEventListener('abort', stop, { once: true });
      // From source, the thread compiles TypeScript before it's ready, which is slow on a
      // busy test machine. Built code (production) starts quickly and keeps the short limit.
      timer = setTimeout(stop, isSource ? SOURCE_START_MS : CV_LIMITS.startMs);
      worker.once('error', crash);
      worker.once('exit', crash);
      worker.on('message', (message: unknown) => {
        if (!started && message === 'ready') {
          started = true;
          clearTimeout(timer);
          timer = setTimeout(stop, CV_LIMITS.extractMs);
          // The caller keeps its own bytes.
          const copy = new Uint8Array(bytes);
          worker.postMessage({ bytes: copy, contentType }, [copy.buffer]);
          return;
        }
        const reply = replySchema.safeParse(message);
        if (started && reply.success) resolve(reply.data);
        else crash();
      });
    });
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    // Wait until it has really stopped before another file can start.
    await worker.terminate();
  }
}
