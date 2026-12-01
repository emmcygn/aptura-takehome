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
