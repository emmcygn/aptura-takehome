import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryQueue } from './adapters/memory-queue.js';
import { SqsQueue } from './adapters/sqs-queue.js';
import { DEFAULT_DEDUPE_TTL_SECONDS, MemoryDedupeStore, QueueError, type Queue } from './queue.js';
import { AWS_TARGET, AWS_TEST_QUEUE_PREFIX, awsTestEnv, testEnv } from './test-env.js';

const quiet = { warn: () => undefined, error: () => undefined };

// Test-only job names, merged into the shared registry.
declare module './queue.js' {
  interface JobPayloads {
    'test.ping': { n: number };
  }
}

interface Harness {
  queue: Queue;
  /** Raw bodies of messages parked in the dead-letter queue. */
  deadLetters(): Promise<{ name: string }[]>;
  cleanup(): Promise<void>;
  /** Only set for real SQS queues. */
  queueUrl?: string;
}

const MAX_RECEIVE = 5;

function memoryHarness(): Promise<Harness> {
  const queue = new MemoryQueue({
    visibilityTimeoutMs: 40,
    maxReceiveCount: MAX_RECEIVE,
    pollIntervalMs: 5,
    dedupe: new MemoryDedupeStore(),
    logger: quiet,
  });
  return Promise.resolve({
    queue,
    deadLetters: () => Promise.resolve(queue.deadLetters()),
    cleanup: () => Promise.resolve(),
  });
}

const targetEnv = (overrides: Record<string, string> = {}) =>
  AWS_TARGET ? awsTestEnv(overrides) : testEnv(overrides);

// Real AWS: default credential chain (AWS_PROFILE), no endpoint, no static keys.
const sqs = AWS_TARGET
  ? new SQSClient({ region: awsTestEnv().SQS_REGION ?? 'eu-west-2' })
  : new SQSClient({
      region: 'us-east-1',
      endpoint: 'http://localhost:9324',
      credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
    });

const QUEUE_PREFIX = AWS_TARGET ? AWS_TEST_QUEUE_PREFIX : 'test-';

async function sqsHarness(): Promise<Harness> {
  // Unique per run: SQS will not let a deleted name be reused for ~60 s.
  const suffix = randomUUID().slice(0, 8);
  const created: string[] = [];
  const deleteAll = async (): Promise<void> => {
    for (const url of created.splice(0)) {
      try {
        await sqs.send(new DeleteQueueCommand({ QueueUrl: url }));
      } catch {
        // already gone, or never fully created
      }
    }
  };
  try {
    const dlqUrl = (
      await sqs.send(new CreateQueueCommand({ QueueName: `${QUEUE_PREFIX}dlq-${suffix}` }))
    ).QueueUrl as string;
    created.push(dlqUrl);
    const dlqArn = (
      await sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
      )
    ).Attributes?.QueueArn as string;
    const queueUrl = (
      await sqs.send(
        new CreateQueueCommand({
          QueueName: `${QUEUE_PREFIX}jobs-${suffix}`,
          Attributes: {
            VisibilityTimeout: '1',
            RedrivePolicy: JSON.stringify({
              deadLetterTargetArn: dlqArn,
              maxReceiveCount: String(MAX_RECEIVE),
            }),
          },
        }),
      )
    ).QueueUrl as string;
    created.push(queueUrl);

    const queue = new SqsQueue({
      env: targetEnv({ SQS_QUEUE_URL: queueUrl }),
      dedupe: new MemoryDedupeStore(),
      logger: quiet,
      waitTimeSeconds: 2,
    });
    return {
      queue,
      queueUrl,
      async deadLetters() {
        const out = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: dlqUrl,
            MaxNumberOfMessages: 10,
            VisibilityTimeout: 0,
            // Long poll: real SQS short polls sample only some servers.
            WaitTimeSeconds: 1,
          }),
        );
        // With VisibilityTimeout 0 real SQS can return the same message several
        // times in one batch; count each message once.
        const unique = new Map((out.Messages ?? []).map((m) => [m.MessageId, m.Body]));
        return [...unique.values()].map((b) => JSON.parse(b ?? '{}') as { name: string });
      },
      cleanup: deleteAll,
    };
  } catch (error) {
    await deleteAll();
    throw error;
  }
}

// `pnpm test:aws` runs the same suite against real SQS and nothing else.
const harnesses: [string, () => Promise<Harness>][] = AWS_TARGET
  ? [['sqs (real AWS)', sqsHarness]]
  : [
      ['memory', memoryHarness],
      ['sqs (ElasticMQ)', sqsHarness],
    ];

async function waitFor(
  check: () => boolean | Promise<boolean>,
  ms = AWS_TARGET ? 60_000 : 20_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

describe.each(harnesses)('Queue contract: %s', (_name, make) => {
  const cleanups: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const c of cleanups) await c();
  });

  async function setup(): Promise<Harness> {
    const h = await make();
    cleanups.push(h.cleanup);
    return h;
  }

  async function runConsumer(
    queue: Queue,
    handlers: Parameters<Queue['consume']>[0],
  ): Promise<{ stop(): Promise<void> }> {
    const controller = new AbortController();
    const done = queue.consume(handlers, controller.signal);
    return {
      async stop() {
        controller.abort();
        await done;
      },
    };
  }

  it('delivers an enqueued job with its payload and attempt number', async () => {
    const { queue } = await setup();
    const seen: { n: number; attempt: number; id: string }[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (p, meta) => {
        seen.push({ n: p.n, attempt: meta.attempt, id: meta.messageId });
        return Promise.resolve();
      },
    });
    await queue.enqueue('test.ping', { n: 7 });
    await waitFor(() => seen.length === 1);
    await consumer.stop();
    expect(seen[0]).toMatchObject({ n: 7, attempt: 1 });
    expect(seen[0]?.id).toBeTruthy();
  });

  it('gives every send of one jobId the same job id, whatever the message id', async () => {
    const { queue } = await setup();
    const seen: { jobId: string; messageId: string }[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (_p, meta) => {
        seen.push({ jobId: meta.jobId, messageId: meta.messageId });
        return Promise.resolve();
      },
    });
    const jobId = randomUUID();
    await queue.enqueue('test.ping', { n: 1 }, { jobId });
    await queue.enqueue('test.ping', { n: 1 }, { jobId });
    await waitFor(() => seen.length === 2);
    await consumer.stop();

    expect(seen.map((s) => s.jobId)).toEqual([jobId, jobId]);
    expect(seen[0]?.messageId).not.toBe(seen[1]?.messageId);
  });

  it('falls back to the message id for a job sent without a jobId', async () => {
    const { queue } = await setup();
    const seen: { jobId: string; messageId: string }[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (_p, meta) => {
        seen.push({ jobId: meta.jobId, messageId: meta.messageId });
        return Promise.resolve();
      },
    });
    await queue.enqueue('test.ping', { n: 1 });
    await waitFor(() => seen.length === 1);
    await consumer.stop();

    expect(seen[0]?.jobId).toBe(seen[0]?.messageId);
  });

  it('answers a ping', async () => {
    const { queue } = await setup();
    await expect(queue.ping()).resolves.toBeUndefined();
  });

  it('redelivers when the handler throws, with an increasing attempt number', async () => {
    const { queue } = await setup();
    const attempts: number[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (_p, meta) => {
        attempts.push(meta.attempt);
        if (meta.attempt < 3) return Promise.reject(new Error('boom'));
        return Promise.resolve();
      },
    });
    await queue.enqueue('test.ping', { n: 1 });
    await waitFor(() => attempts.length >= 3);
    await consumer.stop();
    expect(attempts.slice(0, 3)).toEqual([1, 2, 3]);
  });

  it('moves the job to the dead-letter queue after 5 failed attempts', async () => {
    const { queue, deadLetters } = await setup();
    let calls = 0;
    const consumer = await runConsumer(queue, {
      'test.ping': () => {
        calls += 1;
        return Promise.reject(new Error('always fails'));
      },
    });
    await queue.enqueue('test.ping', { n: 2 });
    await waitFor(async () => (await deadLetters()).length === 1);
    await consumer.stop();
    expect(calls).toBe(MAX_RECEIVE);
    expect((await deadLetters())[0]?.name).toBe('test.ping');
  });

  it('never deletes a job with no handler, so it ends up dead-lettered', async () => {
    const { queue, deadLetters } = await setup();
    const consumer = await runConsumer(queue, {});
    await queue.enqueue('test.ping', { n: 3 });
    await waitFor(async () => (await deadLetters()).length === 1);
    await consumer.stop();
  });

  it('drops exact repeats and rejects different payloads with the same dedupeKey', async () => {
    const { queue } = await setup();
    const seen: number[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (p) => {
        seen.push(p.n);
        return Promise.resolve();
      },
    });
    const key = `k-${randomUUID()}`;
    await queue.enqueue('test.ping', { n: 1 }, { dedupeKey: key });
    await queue.enqueue('test.ping', { n: 1 }, { dedupeKey: key });
    await expect(queue.enqueue('test.ping', { n: 2 }, { dedupeKey: key })).rejects.toThrow(
      /conflicting job key/,
    );
    await queue.enqueue('test.ping', { n: 3 }, { dedupeKey: `other-${key}` });
    await waitFor(() => seen.length >= 2);
    await new Promise((r) => setTimeout(r, 300));
    await consumer.stop();
    expect(seen.sort()).toEqual([1, 3]);
  });

  it('honours delaySeconds', async () => {
    const { queue } = await setup();
    const seen: number[] = [];
    const consumer = await runConsumer(queue, {
      'test.ping': (p) => {
        seen.push(p.n);
        return Promise.resolve();
      },
    });
    const start = Date.now();
    await queue.enqueue('test.ping', { n: 9 }, { delaySeconds: 1 });
    await new Promise((r) => setTimeout(r, 400));
    expect(seen).toEqual([]);
    await waitFor(() => seen.length === 1);
    await consumer.stop();
    expect(Date.now() - start).toBeGreaterThanOrEqual(900);
  });

  it.each([901, 1.5, -1, Number.NaN])(
    'rejects delaySeconds=%s with a QueueError',
    async (delaySeconds) => {
      const { queue } = await setup();
      await expect(queue.enqueue('test.ping', { n: 1 }, { delaySeconds })).rejects.toBeInstanceOf(
        QueueError,
      );
    },
  );

  it('accepts delaySeconds at both ends of the range', async () => {
    const { queue } = await setup();
    await expect(
      queue.enqueue('test.ping', { n: 1 }, { delaySeconds: 0 }),
    ).resolves.toBeUndefined();
    await expect(
      queue.enqueue('test.ping', { n: 1 }, { delaySeconds: 900 }),
    ).resolves.toBeUndefined();
  });

  it('does not claim the dedupeKey when the delay is invalid', async () => {
    const { queue } = await setup();
    const key = `k-${randomUUID()}`;
    await expect(
      queue.enqueue('test.ping', { n: 1 }, { delaySeconds: 901, dedupeKey: key }),
    ).rejects.toBeInstanceOf(QueueError);
    await expect(
      queue.enqueue('test.ping', { n: 1 }, { delaySeconds: 1, dedupeKey: key }),
    ).resolves.toBeUndefined();
  });

  it('resolves consume after abort, once in-flight handlers finish', async () => {
    const { queue } = await setup();
    let finished = false;
    let started = false;
    const consumer = await runConsumer(queue, {
      'test.ping': async () => {
        started = true;
        await new Promise((r) => setTimeout(r, 300));
        finished = true;
      },
    });
    await queue.enqueue('test.ping', { n: 1 });
    await waitFor(() => started);
    await consumer.stop();
    expect(finished).toBe(true);
  });
});

describe.skipIf(AWS_TARGET)('MemoryDedupeStore', () => {
  it('claims a key once until its ttl expires', async () => {
    let now = 1_000_000;
    const store = new MemoryDedupeStore(() => now);
    expect(await store.claim('a', 60, 'test')).toEqual(expect.any(String));
    expect(await store.claim('a', 60, 'test')).toBe(false);
    expect(await store.claim('b', 60, 'test')).toEqual(expect.any(String));
    now += 61_000;
    expect(await store.claim('a', 60, 'test')).toEqual(expect.any(String));
  });

  it('lets a key be claimed again after release', async () => {
    const store = new MemoryDedupeStore();
    const token = await store.claim('a', 60, 'test');
    if (!token) throw new Error('missing claim');
    await store.release('a', token);
    expect(await store.claim('a', 60, 'test')).toEqual(expect.any(String));
  });
});

class RecordingDedupeStore extends MemoryDedupeStore {
  readonly claimed: { key: string; ttlSeconds: number }[] = [];
  readonly releases: string[] = [];

  override claim(key: string, ttlSeconds: number, fingerprint: string): Promise<string | false> {
    this.claimed.push({ key, ttlSeconds });
    return super.claim(key, ttlSeconds, fingerprint);
  }

  override release(key: string, token: string): Promise<void> {
    this.releases.push(key);
    return super.release(key, token);
  }
}

describe('SqsQueue.ping', () => {
  it('rejects when the queue does not exist', async () => {
    const h = await sqsHarness();
    try {
      const missing = new SqsQueue({
        env: targetEnv({
          SQS_QUEUE_URL: (h.queueUrl as string).replace(
            /[^/]+$/,
            `${QUEUE_PREFIX}missing-${randomUUID().slice(0, 8)}`,
          ),
        }),
        logger: quiet,
      });
      await expect(missing.ping()).rejects.toThrow();
    } finally {
      await h.cleanup();
    }
  });
});

describe('dedupe claim lifecycle', () => {
  it('claims for 300 seconds by default and honours dedupeTtlSeconds', async () => {
    if (!AWS_TARGET) {
      const store = new RecordingDedupeStore();
      const q = new MemoryQueue({ dedupe: store, logger: quiet });
      await q.enqueue('test.ping', { n: 1 }, { dedupeKey: 'a' });
      const custom = new MemoryQueue({ dedupe: store, dedupeTtlSeconds: 42, logger: quiet });
      await custom.enqueue('test.ping', { n: 1 }, { dedupeKey: 'b' });
      expect(DEFAULT_DEDUPE_TTL_SECONDS).toBe(300);
      expect(store.claimed).toEqual([
        { key: 'a', ttlSeconds: 300 },
        { key: 'b', ttlSeconds: 42 },
      ]);
    }

    const h = await sqsHarness();
    try {
      const sqsStore = new RecordingDedupeStore();
      const sqsQueue = new SqsQueue({
        env: targetEnv({ SQS_QUEUE_URL: h.queueUrl as string }),
        dedupe: sqsStore,
        dedupeTtlSeconds: 7,
        logger: quiet,
      });
      await sqsQueue.enqueue('test.ping', { n: 1 }, { dedupeKey: 'c' });
      expect(sqsStore.claimed).toEqual([{ key: 'c', ttlSeconds: 7 }]);
    } finally {
      await h.cleanup();
    }
  });

  it('releases the claim when the send fails, so a retry gets through', async () => {
    const store = new RecordingDedupeStore();
    const h = await sqsHarness();
    try {
      // Same account and host as the real queue, but a name that was never created.
      const missingUrl = (h.queueUrl as string).replace(
        /[^/]+$/,
        `${QUEUE_PREFIX}missing-${randomUUID().slice(0, 8)}`,
      );
      const broken = new SqsQueue({
        env: targetEnv({ SQS_QUEUE_URL: missingUrl }),
        dedupe: store,
        logger: quiet,
      });
      const key = `k-${randomUUID()}`;
      await expect(broken.enqueue('test.ping', { n: 1 }, { dedupeKey: key })).rejects.toThrow();
      expect(store.releases).toEqual([key]);

      const working = new SqsQueue({
        env: targetEnv({ SQS_QUEUE_URL: h.queueUrl as string }),
        dedupe: store,
        logger: quiet,
      });
      await working.enqueue('test.ping', { n: 2 }, { dedupeKey: key });
      expect(store.claimed.map((c) => c.key)).toEqual([key, key]);
      expect(store.releases).toEqual([key]);
    } finally {
      await h.cleanup();
    }
  });
});
