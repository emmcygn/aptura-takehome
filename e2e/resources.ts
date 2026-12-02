import { createRequire } from 'node:module';
import type * as S3 from '@aws-sdk/client-s3';
import type * as SQS from '@aws-sdk/client-sqs';
import type { Env } from '../packages/config/src/env.js';
import { materializeLocalDemo } from '../apps/api/src/reset.js';
import { createDb } from '../packages/db/src/client.js';
import { runMigrations } from '../packages/db/src/migrate.js';
import { seed } from '../packages/db/src/seed.js';
import { S3BlobStore } from '../packages/ports/src/adapters/s3-blob.js';
import { SqsQueue } from '../packages/ports/src/adapters/sqs-queue.js';
import { runOnServer } from '../packages/db/src/testing/scratch.js';
import {
  assertDatabaseUrl,
  assertQueueUrl,
  bucketCredentials,
  bucketEndpoint,
  maintenanceUrl,
  queueEndpoint,
  region,
  runSettings,
  seedPassword,
} from './runtime.js';

// This entry point runs one operation in its own group so a stuck driver can be stopped.
const require = createRequire(new URL('../packages/ports/package.json', import.meta.url));
const {
  S3Client,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  NoSuchBucket,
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

const [operation, id] = process.argv.slice(2);

async function run() {
  if (id === undefined) throw new Error('Missing E2E run ID');
  const { databaseName, databaseUrl, resourceName } = runSettings(id);
  switch (operation) {
    case 'create-database':
    case 'drop-database': {
      assertDatabaseUrl(databaseUrl);
      // Bound the server statement as well as the subprocess waiting for it.
      const admin = new URL(maintenanceUrl);
      admin.searchParams.set('connect_timeout', '3');
      admin.searchParams.set('statement_timeout', '7000');
      await runOnServer(
        admin.href,
        operation === 'create-database'
          ? `CREATE DATABASE "${databaseName}"`
          : `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
      );
      return;
    }
    case 'migrate-database':
    case 'seed-database': {
      assertDatabaseUrl(databaseUrl);
      const wireTimeoutMs = operation === 'migrate-database' ? 30_000 : 7_000;
      const target = new URL(databaseUrl);
      target.searchParams.set('statement_timeout', String(wireTimeoutMs));
      const db = createDb(target.href, { max: 1, wireTimeoutMs });
      try {
        if (operation === 'migrate-database') {
          await runMigrations(db);
        } else if (!(await seed(db, { password: seedPassword })).seeded) {
          throw new Error('Expected an empty test database');
        }
      } finally {
        await db.$client.end({ timeout: 5 });
      }
      return;
    }
    case 'store-demo-pdfs': {
      // Only this run's own database and bucket, so nothing else writes here.
      assertDatabaseUrl(databaseUrl);
      const db = createDb(databaseUrl, { max: 1, wireTimeoutMs: 7_000 });
      try {
        const blob = new S3BlobStore({
          S3_ENDPOINT: bucketEndpoint,
          S3_BUCKET: resourceName,
          S3_REGION: region,
          S3_ACCESS_KEY_ID: bucketCredentials.accessKeyId,
          S3_SECRET_ACCESS_KEY: bucketCredentials.secretAccessKey,
        });
        // The same demo step as `pnpm db:reset`: demo CVs, the experts' own skills and fields, and
        // the signed demo PDFs. It reads only NODE_ENV.
        await materializeLocalDemo(db, { NODE_ENV: 'test' } as Env, () => blob);
      } finally {
        await db.$client.end({ timeout: 5 });
      }
      return;
    }
    case 'check-queue':
    case 'create-queue':
    case 'delete-queue':
    case 'ping-queue': {
      const queueUrl = `${queueEndpoint}/000000000000/${resourceName}`;
      assertQueueUrl(queueUrl, resourceName);
      if (operation === 'ping-queue') {
        await new SqsQueue({
          env: {
            SQS_ENDPOINT: queueEndpoint,
            SQS_QUEUE_URL: queueUrl,
            SQS_REGION: region,
            S3_REGION: region,
          },
        }).ping();
        return;
      }
      const client = new SQSClient({
        ...requestOptions,
        region,
        endpoint: queueEndpoint,
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      });
      try {
        if (operation === 'check-queue') {
          await client.send(new GetQueueUrlCommand({ QueueName: resourceName }));
          throw new Error('The isolated queue name is already in use');
        }
        if (operation === 'create-queue') {
          const reply = await client.send(new CreateQueueCommand({ QueueName: resourceName }));
          assertQueueUrl(reply.QueueUrl ?? '', resourceName);
        } else {
          await client.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
        }
      } catch (error) {
        if (
          (operation !== 'check-queue' && operation !== 'delete-queue') ||
          !(error instanceof QueueDoesNotExist)
        )
          throw error;
      } finally {
        client.destroy();
      }
      return;
    }
    case 'create-bucket':
    case 'delete-bucket': {
      const client = new S3Client({
        ...requestOptions,
        region,
        endpoint: bucketEndpoint,
        credentials: bucketCredentials,
        forcePathStyle: true,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
      try {
        if (operation === 'create-bucket') {
          await client.send(new CreateBucketCommand({ Bucket: resourceName }));
        } else {
          // Nothing should still be writing. Empty the unversioned bucket in batches.
          for (;;) {
            const { Contents } = await client.send(
              new ListObjectsV2Command({ Bucket: resourceName }),
            );
            if (!Contents?.length) break;
            const Objects = Contents.map(({ Key }) => {
              if (Key === undefined) throw new Error('MinIO returned an object without a key');
              return { Key };
            });
            const { Errors } = await client.send(
              new DeleteObjectsCommand({ Bucket: resourceName, Delete: { Objects, Quiet: true } }),
            );
            if (Errors?.length) throw new Error('MinIO did not remove all the test objects');
          }
          await client.send(new DeleteBucketCommand({ Bucket: resourceName }));
        }
      } catch (error) {
        if (operation !== 'delete-bucket' || !(error instanceof NoSuchBucket)) throw error;
      } finally {
        client.destroy();
      }
      return;
    }
    default:
      throw new Error('Unknown resource operation');
  }
}

try {
  await run();
} catch {
  process.exitCode = 1;
}
