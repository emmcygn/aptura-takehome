import { randomUUID } from 'node:crypto';
import { consoleLogger, type Logger } from '../logger.js';
import {
  DEFAULT_DEDUPE_TTL_SECONDS,
  MemoryDedupeStore,
  assertValidDelay,
  decodeJob,
  encodeJob,
  findHandler,
  type DedupeStore,
  type EnqueueOptions,
  type JobHandlers,
  type JobPayloads,
  type Queue,
} from '../queue.js';

interface StoredMessage {
  id: string;
  body: string;
  visibleAt: number;
  receiveCount: number;
}

export interface MemoryQueueOptions {
  /** How long a received message stays hidden before redelivery. */
  visibilityTimeoutMs?: number;
  /** A message received more than this many times moves to the DLQ. */
  maxReceiveCount?: number;
  pollIntervalMs?: number;
  dedupe?: DedupeStore;
  /** How long a `dedupeKey` claim lasts. Default 300. */
  dedupeTtlSeconds?: number;
  logger?: Logger;
}

/** In-memory queue that mimics SQS visibility, redelivery and redrive. */
export class MemoryQueue implements Queue {
  private readonly messages: StoredMessage[] = [];
  private readonly dead: StoredMessage[] = [];
  private readonly visibilityTimeoutMs: number;
  private readonly maxReceiveCount: number;
  private readonly pollIntervalMs: number;
  private readonly dedupe: DedupeStore;
  private readonly dedupeTtlSeconds: number;
  private readonly logger: Logger;

  constructor(opts: MemoryQueueOptions = {}) {
    this.dedupeTtlSeconds = opts.dedupeTtlSeconds ?? DEFAULT_DEDUPE_TTL_SECONDS;
    this.visibilityTimeoutMs = opts.visibilityTimeoutMs ?? 30_000;
    this.maxReceiveCount = opts.maxReceiveCount ?? 5;
    this.pollIntervalMs = opts.pollIntervalMs ?? 10;
    this.dedupe = opts.dedupe ?? new MemoryDedupeStore();
    this.logger = opts.logger ?? consoleLogger;
  }

  async enqueue<K extends keyof JobPayloads>(
    name: K,
    payload: JobPayloads[K],
    opts: EnqueueOptions = {},
  ): Promise<void> {
    assertValidDelay(opts.delaySeconds);
    if (opts.dedupeKey !== undefined) {
      const claimed = await this.dedupe.claim(opts.dedupeKey, this.dedupeTtlSeconds);
      if (!claimed) return;
    }
    this.messages.push({
      id: randomUUID(),
      body: encodeJob(name, payload, opts.jobId),
      visibleAt: Date.now() + (opts.delaySeconds ?? 0) * 1000,
      receiveCount: 0,
    });
  }

  async consume(handlers: JobHandlers, signal: AbortSignal): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    while (!signal.aborted) {
      const message = this.receive();
      if (message === undefined) {
        await sleep(this.pollIntervalMs, signal);
        continue;
      }
      const task = this.handle(message, handlers).finally(() => inFlight.delete(task));
      inFlight.add(task);
    }
    await Promise.all(inFlight);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  /** Messages that exhausted their receive count. */
  deadLetters(): { name: string; payload: unknown }[] {
    return this.dead.flatMap((m) => {
      const job = decodeJob(m.body);
      return job === undefined ? [] : [job];
    });
  }

  private receive(): StoredMessage | undefined {
    const now = Date.now();
    for (const message of [...this.messages]) {
      if (message.visibleAt > now) continue;
      if (message.receiveCount >= this.maxReceiveCount) {
        this.messages.splice(this.messages.indexOf(message), 1);
        this.dead.push(message);
        continue;
      }
      message.receiveCount += 1;
      message.visibleAt = now + this.visibilityTimeoutMs;
      return message;
    }
    return undefined;
  }

  private async handle(message: StoredMessage, handlers: JobHandlers): Promise<void> {
    const job = decodeJob(message.body);
    const handler = job === undefined ? undefined : findHandler(handlers, job.name);
    if (job === undefined || handler === undefined) {
      this.logger.warn('queue: no handler for job; leaving it for redelivery/DLQ', {
        messageId: message.id,
        name: job?.name,
      });
      return;
    }
    try {
      await handler(job.payload, {
        jobId: job.jobId ?? message.id,
        messageId: message.id,
        attempt: message.receiveCount,
      });
    } catch (error) {
      this.logger.error('queue: handler failed; message will be redelivered', {
        messageId: message.id,
        name: job.name,
        attempt: message.receiveCount,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const index = this.messages.indexOf(message);
    if (index >= 0) this.messages.splice(index, 1);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
