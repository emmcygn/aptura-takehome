import type { SQSClient } from '@aws-sdk/client-sqs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqsQueue } from './sqs-queue.js';

const clientOf = (q: SqsQueue): SQSClient => (q as unknown as { client: SQSClient }).client;

describe('SqsQueue client config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('without an endpoint uses the SDK default credential chain, not dummy keys', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAFROMCHAIN');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-from-chain');
    const q = new SqsQueue({
      env: {
        SQS_ENDPOINT: undefined,
        SQS_QUEUE_URL: 'https://sqs.eu-west-2.amazonaws.com/123456789012/aptura-test-x',
        SQS_REGION: 'eu-west-2',
        S3_REGION: 'eu-west-2',
      },
    });
    expect((await clientOf(q).config.credentials()).accessKeyId).toBe('AKIAFROMCHAIN');
    expect(await clientOf(q).config.region()).toBe('eu-west-2');
  });

  it('with an endpoint (ElasticMQ) uses dummy credentials', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAFROMCHAIN');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-from-chain');
    const q = new SqsQueue({
      env: {
        SQS_ENDPOINT: 'http://localhost:9324',
        SQS_QUEUE_URL: 'http://localhost:9324/000000000000/q',
        SQS_REGION: undefined,
        S3_REGION: 'us-east-1',
      },
    });
    expect((await clientOf(q).config.credentials()).accessKeyId).toBe('local');
  });
});

it('passes the relay deadline to the SDK send', async () => {
  const queue = new SqsQueue({
    env: {
      SQS_ENDPOINT: 'http://localhost:9324',
      SQS_QUEUE_URL: 'http://localhost:9324/000000000000/q',
      SQS_REGION: undefined,
      S3_REGION: 'us-east-1',
    },
  });
  const send = vi.spyOn(clientOf(queue), 'send').mockResolvedValue(undefined);
  const signal = new AbortController().signal;
  const options = { signal, jobId: '01936f3e-7b1a-7c3d-8e4f-0123456789ab' };
  await queue.enqueue('notification.dispatch', { eventId: options.jobId }, options);
  expect(send).toHaveBeenCalledWith(expect.anything(), { abortSignal: expect.any(AbortSignal) });
  const sdkOptions = send.mock.calls[0]?.[1] as { abortSignal: AbortSignal };
  expect(sdkOptions.abortSignal.aborted).toBe(false);
});

it('cancels an in-flight SDK transport and cancels a receive during shutdown', async () => {
  const queue = new SqsQueue({
    env: {
      SQS_ENDPOINT: 'http://localhost:9324',
      SQS_QUEUE_URL: 'http://localhost:9324/000000000000/q',
      SQS_REGION: undefined,
      S3_REGION: 'us-east-1',
    },
  });
  const client = clientOf(queue);
  let entered = (): void => undefined;
  let cancelled = 0;
  const transport = vi.spyOn(client.config.requestHandler, 'handle').mockImplementation(
    async (_request, options) =>
      new Promise((_resolve, reject) => {
        entered();
        const signal =
          options !== null && typeof options === 'object' && 'abortSignal' in options
            ? options.abortSignal
            : undefined;
        if (!(signal instanceof AbortSignal)) {
          reject(new Error('missing transport signal'));
          return;
        }
        signal.onabort = () => {
          cancelled += 1;
          reject(Object.assign(new Error('transport cancelled'), { name: 'AbortError' }));
        };
      }),
  );

  try {
    for (const operation of ['send', 'receive'] as const) {
      const controller = new AbortController();
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const result =
        operation === 'send'
          ? expect(
              queue.sendEnvelope(
                {
                  name: 'notification.dispatch',
                  payload: {},
                  jobId: '01936f3e-7b1a-7c3d-8e4f-0123456789ab',
                },
                controller.signal,
              ),
            ).rejects.toThrow(/transport cancelled/)
          : expect(queue.consume({}, controller.signal)).resolves.toBeUndefined();
      await started;
      controller.abort();
      await result;
    }
    expect(cancelled).toBe(2);
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    client.destroy();
  }
});

it('stops the consumer when a receive ignores network cancellation', async () => {
  vi.useFakeTimers();
  const queue = new SqsQueue({
    env: {
      SQS_ENDPOINT: 'http://localhost:9324',
      SQS_QUEUE_URL: 'http://localhost:9324/000000000000/q',
      SQS_REGION: undefined,
      S3_REGION: 'us-east-1',
    },
  });
  let release!: (value: { Messages: [] }) => void;
  const stuck = new Promise<{ Messages: [] }>((resolve) => {
    release = resolve;
  });
  const send = vi.spyOn(clientOf(queue), 'send').mockImplementation(() => stuck);
  const stop = new AbortController();
  const failed = vi.fn();
  const consuming = queue.consume({}, stop.signal).catch(failed);
  try {
    stop.abort();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'queue transport did not settle',
      }),
    );
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    release({ Messages: [] });
    await consuming;
    vi.useRealTimers();
  }
});
