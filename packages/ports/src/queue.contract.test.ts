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
import { testEnv } from './test-env.js';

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

const sqs = new SQSClient({
  region: 'us-east-1',
  endpoint: 'http://localhost:9324',
  credentials: { accessKeyId: 'x', secretAccessKey: 'x' },
});

async function sqsHarness(): Promise<Harness> {
  const suffix = randomUUID().slice(0, 8);
  const dlqUrl = (await sqs.send(new CreateQueueCommand({ QueueName: `test-dlq-${suffix}` })))
    .QueueUrl as string;
  const dlqArn = (
    await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }),
    )
  ).Attributes?.QueueArn as string;
  const queueUrl = (
    await sqs.send(
      new CreateQueueCommand({
        QueueName: `test-jobs-${suffix}`,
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

  const queue = new SqsQueue({
    env: testEnv({ SQS_QUEUE_URL: queueUrl }),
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
        }),
      );
      return (out.Messages ?? []).map((m) => JSON.parse(m.Body ?? '{}') as { name: string });
    },
    async cleanup() {
      await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
      await sqs.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }));
    },
  };
}

const harnesses: [string, () => Promise<Harness>][] = [
  ['memory', memoryHarness],
  ['sqs (ElasticMQ)', sqsHarness],
];

async function waitFor(check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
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

  it('drops a second enqueue with the same dedupeKey', async () => {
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
    await queue.enqueue('test.ping', { n: 2 }, { dedupeKey: key });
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

describe('MemoryDedupeStore', () => {
  it('claims a key once until its ttl expires', async () => {
    let now = 1_000_000;
    const store = new MemoryDedupeStore(() => now);
    expect(await store.claim('a', 60)).toBe(true);
    expect(await store.claim('a', 60)).toBe(false);
    expect(await store.claim('b', 60)).toBe(true);
    now += 61_000;
    expect(await store.claim('a', 60)).toBe(true);
  });

  it('lets a key be claimed again after release', async () => {
    const store = new MemoryDedupeStore();
    await store.claim('a', 60);
    await store.release('a');
    expect(await store.claim('a', 60)).toBe(true);
  });
});

class RecordingDedupeStore extends MemoryDedupeStore {
  readonly claimed: { key: string; ttlSeconds: number }[] = [];
  readonly releases: string[] = [];

  override claim(key: string, ttlSeconds: number): Promise<boolean> {
    this.claimed.push({ key, ttlSeconds });
    return super.claim(key, ttlSeconds);
  }

  override release(key: string): Promise<void> {
    this.releases.push(key);
    return super.release(key);
  }
}

describe('dedupe claim lifecycle', () => {
  it('claims for 300 seconds by default and honours dedupeTtlSeconds', async () => {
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

    const h = await sqsHarness();
    try {
      const sqsStore = new RecordingDedupeStore();
      const sqsQueue = new SqsQueue({
        env: testEnv({ SQS_QUEUE_URL: h.queueUrl as string }),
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
    const broken = new SqsQueue({
      env: testEnv({ SQS_QUEUE_URL: 'http://localhost:9324/000000000000/does-not-exist-queue' }),
      dedupe: store,
      logger: quiet,
    });
    const key = `k-${randomUUID()}`;
    await expect(broken.enqueue('test.ping', { n: 1 }, { dedupeKey: key })).rejects.toThrow();
    expect(store.releases).toEqual([key]);

    const h = await sqsHarness();
    try {
      const working = new SqsQueue({
        env: testEnv({ SQS_QUEUE_URL: h.queueUrl as string }),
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
