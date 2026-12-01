import { createRequire } from 'node:module';
import type * as S3 from '@aws-sdk/client-s3';
import type * as SQS from '@aws-sdk/client-sqs';
import { loadEnv } from '../packages/config/src/index.js';
import { createDb } from '../packages/db/src/client.js';
import { seed } from '../packages/db/src/seed.js';
import { createTestDatabase } from '../packages/db/src/testing/test-database.js';
import { SqsQueue } from '../packages/ports/src/adapters/sqs-queue.js';
import {
  assertDatabaseUrl,
  assertQueueUrl,
  assertResourceName,
  bucketCredentials,
  bucketEndpoint,
  maintenanceUrl,
  queueEndpoint,
  region,
  seedPassword,
  serviceEnv,
  type Cleanup,
  type RunSettings,
} from './runtime.js';

// Provision with the SDKs already declared by the ports package.
const require = createRequire(new URL('../packages/ports/package.json', import.meta.url));
const {
  S3Client,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3') as typeof S3;
const { SQSClient, CreateQueueCommand, DeleteQueueCommand, GetQueueUrlCommand, QueueDoesNotExist } =
  require('@aws-sdk/client-sqs') as typeof SQS;

const requestOptions = {
  maxAttempts: 1,
  requestHandler: {
    connectionTimeout: 2_000,
    requestTimeout: 5_000,
    throwOnRequestTimeout: true,
  },
};

async function createQueue(name: string, cleanup: Cleanup) {
  const expected = `${queueEndpoint}/000000000000/${name}`;
  assertQueueUrl(expected, name);
  const client = new SQSClient({
    ...requestOptions,
    region,
    endpoint: queueEndpoint,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  cleanup.add('ElasticMQ client', async () => client.destroy());
  try {
    await client.send(new GetQueueUrlCommand({ QueueName: name }));
    throw new Error('The isolated queue name is already in use');
  } catch (error) {
    if (!(error instanceof QueueDoesNotExist)) throw error;
  }
  const { QueueUrl: url } = await client.send(new CreateQueueCommand({ QueueName: name }));
  // Only the known local target can be deleted, even if the service returns an invalid URL.
  cleanup.add('ElasticMQ test queue', async () => {
    assertQueueUrl(expected, name);
    await client.send(new DeleteQueueCommand({ QueueUrl: expected }));
  });
  if (url === undefined) throw new Error('ElasticMQ did not return the created queue URL');
  assertQueueUrl(url, name);
  return url;
}

async function createBucket(name: string, cleanup: Cleanup) {
  // The same run name is reserved for both local services.
  assertResourceName(name);
  const client = new S3Client({
    ...requestOptions,
    region,
    endpoint: bucketEndpoint,
    credentials: bucketCredentials,
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  cleanup.add('MinIO client', async () => client.destroy());
  await client.send(new CreateBucketCommand({ Bucket: name }));
  cleanup.add('MinIO test bucket', async () => {
    assertResourceName(name);
    // The bucket is unversioned. After everything has stopped writing to it,
    // remove up to 1000 keys at a time, starting again from the first page.
    for (;;) {
      const { Contents } = await client.send(new ListObjectsV2Command({ Bucket: name }));
      if (!Contents?.length) break;
      const Objects = Contents.map(({ Key }) => {
        if (Key === undefined) throw new Error('MinIO returned an object without a key');
        return { Key };
      });
      const { Errors } = await client.send(
        new DeleteObjectsCommand({ Bucket: name, Delete: { Objects, Quiet: true } }),
      );
      if (Errors?.length) throw new Error('MinIO did not remove all the test objects');
    }
    await client.send(new DeleteBucketCommand({ Bucket: name }));
  });
}

export async function provision(settings: RunSettings, cleanup: Cleanup, signal: AbortSignal) {
  // The project helper generates an isolated aptura_test_<uuid> database,
  // applies the migrations, and handles its own cleanup if migration fails.
  const database = await createTestDatabase(maintenanceUrl);
  cleanup.add('Postgres test database', async () => {
    assertDatabaseUrl(database.url);
    await database.drop();
  });
  assertDatabaseUrl(database.url);
  signal.throwIfAborted();

  const db = createDb(database.url, { max: 1, wireTimeoutMs: 7_000 });
  try {
    const result = await seed(db, { password: seedPassword });
    if (!result.seeded) throw new Error('Expected an empty test database');
  } finally {
    await db.$client.end({ timeout: 5 });
  }
  signal.throwIfAborted();

  const queue = await createQueue(settings.resourceName, cleanup);
  signal.throwIfAborted();
  await createBucket(settings.resourceName, cleanup);
  signal.throwIfAborted();
  const env = serviceEnv(settings, database.url, queue);
  await new SqsQueue({ env: loadEnv(env) }).ping();
  return env;
}
