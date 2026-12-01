import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { consoleLogger, type Logger } from '../logger.js';
import {
  DEFAULT_DEDUPE_TTL_SECONDS,
  MemoryDedupeStore,
  assertValidDelay,
  decodeJob,
  encodeJob,
  findHandler,
  jobFingerprint,
  type JobEnvelope,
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
    opts.signal?.throwIfAborted();
    const body = encodeJob(name, payload, opts.jobId);
    const { dedupeKey } = opts;
    if (dedupeKey !== undefined) {
      const token = await this.dedupe.claim(
        dedupeKey,
        this.dedupeTtlSeconds,
        jobFingerprint(name, payload, opts.delaySeconds ?? 0, opts.jobId),
      );
      if (!token) return;
      if (opts.signal?.aborted === true) {
        await this.dedupe.release(dedupeKey, token);
        opts.signal.throwIfAborted();
      }
    }
    this.push(body, opts.delaySeconds);
  }

  async sendEnvelope(job: JobEnvelope & { jobId: string }, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.push(encodeJob(job.name, job.payload, job.jobId));
  }

  private push(body: string, delaySeconds = 0): void {
    this.messages.push({
      id: randomUUID(),
      body,
      visibleAt: Date.now() + delaySeconds * 1000,
      receiveCount: 0,
    });
  }

  async consume(handlers: JobHandlers, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const batch: Promise<void>[] = [];
      for (let i = 0; i < 10; i += 1) {
        const message = this.receive();
        if (message === undefined) break;
        batch.push(this.handle(message, handlers, message.receiveCount));
      }
      if (batch.length === 0) {
        await sleep(this.pollIntervalMs, undefined, { signal }).catch(() => undefined);
      }
      await Promise.allSettled(batch);
    }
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

  private async handle(
    message: StoredMessage,
    handlers: JobHandlers,
    attempt: number,
  ): Promise<void> {
    const job = decodeJob(message.body);
    const handler = job === undefined ? undefined : findHandler(handlers, job.name);
    if (job === undefined || handler === undefined) {
      this.logger.warn('queue: no handler for job; leaving it for redelivery/DLQ');
      return;
    }
    try {
      await handler(job.payload, {
        jobId: job.jobId ?? message.id,
        messageId: message.id,
        attempt,
      });
    } catch {
      this.logger.error('queue: handler failed; message will be redelivered', { attempt });
      return;
    }
    const index = this.messages.indexOf(message);
    if (index >= 0 && message.receiveCount === attempt) this.messages.splice(index, 1);
  }
}
