import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
  type Message,
} from '@aws-sdk/client-sqs';
import type { Env } from '@aptura/config';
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

export interface SqsQueueOptions {
  env: Pick<Env, 'SQS_ENDPOINT' | 'SQS_QUEUE_URL' | 'SQS_REGION' | 'S3_REGION'>;
  /** Cross-process dedupe. Defaults to in-process only. */
  dedupe?: DedupeStore;
  /** How long a `dedupeKey` claim lasts. Default 300. */
  dedupeTtlSeconds?: number;
  logger?: Logger;
  /** Long-poll length; SQS allows 0-20. */
  waitTimeSeconds?: number;
}

const MAX_BATCH = 10;
const RETRY_BACKOFF_MS = 1000;

export class SqsQueue implements Queue {
  private readonly client: SQSClient;
  private readonly queueUrl: string;
  private readonly dedupe: DedupeStore;
  private readonly dedupeTtlSeconds: number;
  private readonly logger: Logger;
  private readonly waitTimeSeconds: number;

  constructor(opts: SqsQueueOptions) {
    const { env } = opts;
    this.queueUrl = env.SQS_QUEUE_URL;
    this.dedupe = opts.dedupe ?? new MemoryDedupeStore();
    this.dedupeTtlSeconds = opts.dedupeTtlSeconds ?? DEFAULT_DEDUPE_TTL_SECONDS;
    this.logger = opts.logger ?? consoleLogger;
    this.waitTimeSeconds = opts.waitTimeSeconds ?? 20;
    this.client = new SQSClient({
      region: env.SQS_REGION ?? env.S3_REGION,
      ...(env.SQS_ENDPOINT !== undefined
        ? {
            endpoint: env.SQS_ENDPOINT,
            // ElasticMQ ignores credentials but the SDK insists on some.
            credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
          }
        : {}),
    });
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
    try {
      await this.client.send(
        new SendMessageCommand({
          QueueUrl: this.queueUrl,
          MessageBody: encodeJob(name, payload, opts.jobId),
          ...(opts.delaySeconds !== undefined ? { DelaySeconds: opts.delaySeconds } : {}),
        }),
      );
    } catch (error) {
      // The job never reached the queue, so a retry must be allowed through.
      if (opts.dedupeKey !== undefined) await this.dedupe.release(opts.dedupeKey);
      throw error;
    }
  }

  async consume(handlers: JobHandlers, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let messages: Message[];
      try {
        const out = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: MAX_BATCH,
            WaitTimeSeconds: this.waitTimeSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
          { abortSignal: signal },
        );
        messages = out.Messages ?? [];
      } catch (error) {
        if (signal.aborted) break;
        this.logger.error('queue: receive failed; retrying', {
          error: error instanceof Error ? error.message : String(error),
        });
        await sleep(RETRY_BACKOFF_MS, signal);
        continue;
      }
      // Batch handlers run together; the loop only continues once all settle,
      // which is also what makes shutdown wait for in-flight work.
      await Promise.all(messages.map((m) => this.handle(m, handlers)));
    }
  }

  async ping(): Promise<void> {
    await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: this.queueUrl, AttributeNames: ['QueueArn'] }),
    );
  }

  private async handle(message: Message, handlers: JobHandlers): Promise<void> {
    const messageId = message.MessageId ?? '';
    const job = decodeJob(message.Body ?? '');
    const handler = job === undefined ? undefined : findHandler(handlers, job.name);
    if (job === undefined || handler === undefined) {
      this.logger.warn('queue: no handler for job; leaving it for redelivery/DLQ', {
        messageId,
        name: job?.name,
      });
      return;
    }
    const attempt = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    try {
      await handler(job.payload, { jobId: job.jobId ?? messageId, messageId, attempt });
    } catch (error) {
      this.logger.error('queue: handler failed; message will be redelivered', {
        messageId,
        name: job.name,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (message.ReceiptHandle === undefined) return;
    try {
      // Not signal-bound: a finished handler must still be acknowledged on shutdown.
      await this.client.send(
        new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: message.ReceiptHandle }),
      );
    } catch (error) {
      this.logger.error('queue: delete failed; job may run again', {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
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
