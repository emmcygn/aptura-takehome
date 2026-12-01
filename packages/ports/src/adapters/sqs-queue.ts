import { setTimeout as sleep } from 'node:timers/promises';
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
  jobFingerprint,
  type JobEnvelope,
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
const SEND_TIMEOUT_MS = 10_000;

function withDeadline(ms: number, signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

class QueueTransportStall extends Error {
  constructor() {
    super('queue transport did not settle');
  }
}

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
      maxAttempts: 1,
      requestHandler: {
        connectionTimeout: 3000,
        requestTimeout: 25_000,
        throwOnRequestTimeout: true,
      },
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
    const signal = withDeadline(SEND_TIMEOUT_MS, opts.signal);
    signal.throwIfAborted();
    const body = encodeJob(name, payload, opts.jobId);
    const { dedupeKey, delaySeconds } = opts;
    const token =
      dedupeKey === undefined
        ? false
        : await this.dedupe.claim(
            dedupeKey,
            this.dedupeTtlSeconds,
            jobFingerprint(name, payload, delaySeconds ?? 0, opts.jobId),
          );
    if (dedupeKey !== undefined && !token) return;
    try {
      await this.sendBody(body, signal, delaySeconds);
    } catch (error) {
      if (dedupeKey !== undefined && token) await this.dedupe.release(dedupeKey, token);
      throw error;
    }
  }

  sendEnvelope(job: JobEnvelope & { jobId: string }, signal: AbortSignal): Promise<void> {
    return this.sendBody(
      encodeJob(job.name, job.payload, job.jobId),
      withDeadline(SEND_TIMEOUT_MS, signal),
    );
  }

  private async sendBody(body: string, signal: AbortSignal, delaySeconds?: number): Promise<void> {
    signal.throwIfAborted();
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: body,
        ...(delaySeconds !== undefined ? { DelaySeconds: delaySeconds } : {}),
      }),
      { abortSignal: signal },
    );
  }

  async consume(handlers: JobHandlers, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let messages: Message[];
      try {
        const pollMs = (this.waitTimeSeconds + 5) * 1000;
        const out = await this.awaitTransport(pollMs, () =>
          this.client.send(
            new ReceiveMessageCommand({
              QueueUrl: this.queueUrl,
              MaxNumberOfMessages: MAX_BATCH,
              WaitTimeSeconds: this.waitTimeSeconds,
              MessageSystemAttributeNames: ['ApproximateReceiveCount'],
            }),
            { abortSignal: withDeadline(pollMs, signal) },
          ),
        );
        messages = out.Messages ?? [];
      } catch (error) {
        if (error instanceof QueueTransportStall) throw error;
        if (signal.aborted) break;
        this.logger.error('queue: receive failed; retrying');
        await sleep(RETRY_BACKOFF_MS, undefined, { signal }).catch(() => undefined);
        continue;
      }
      // Batch handlers run together; the loop only continues once all settle,
      // which is also what makes shutdown wait for in-flight work.
      const results = await Promise.allSettled(messages.map((m) => this.handle(m, handlers)));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure !== undefined) throw failure.reason;
    }
  }

  async ping(): Promise<void> {
    await this.client.send(
      new GetQueueAttributesCommand({ QueueUrl: this.queueUrl, AttributeNames: ['QueueArn'] }),
      { abortSignal: withDeadline(3000) },
    );
  }

  private async handle(message: Message, handlers: JobHandlers): Promise<void> {
    const messageId = message.MessageId ?? '';
    const job = decodeJob(message.Body ?? '');
    const handler = job === undefined ? undefined : findHandler(handlers, job.name);
    if (job === undefined || handler === undefined) {
      this.logger.warn('queue: no handler for job; leaving it for redelivery/DLQ');
      return;
    }
    const attempt = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    try {
      await handler(job.payload, { jobId: job.jobId ?? messageId, messageId, attempt });
    } catch {
      this.logger.error('queue: handler failed; message will be redelivered', { attempt });
      return;
    }
    const receipt = message.ReceiptHandle;
    if (receipt === undefined) return;
    try {
      // Not signal-bound: a finished handler must still be acknowledged on shutdown.
      await this.awaitTransport(SEND_TIMEOUT_MS, () =>
        this.client.send(
          new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receipt }),
          { abortSignal: withDeadline(SEND_TIMEOUT_MS) },
        ),
      );
    } catch (error) {
      if (error instanceof QueueTransportStall) throw error;
      this.logger.error('queue: delete failed; job may run again');
    }
  }

  private async awaitTransport<T>(ms: number, request: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        request(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new QueueTransportStall());
            this.client.destroy();
          }, ms + 5_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
