import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CreateQueueCommand, DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createDb, newId, outboxMessages } from '@aptura/db';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

const env = loadTestEnv();

/** Runs the real process. Only these variables reach it, so no env file can matter. */
function startWorker(variables: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      PATH: dirname(process.execPath),
      ...Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      ...variables,
    },
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  return { child, exited, output: () => output };
}

it('relays and runs a job, then exits cleanly on SIGTERM', async () => {
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url, { max: 2 });
  const sqs = new SQSClient({
    region: 'us-east-1',
    endpoint: env.SQS_ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const { QueueUrl = '' } = await sqs.send(
    new CreateQueueCommand({ QueueName: `aptura-t5-${randomUUID()}` }),
  );
  const worker = startWorker({
    NODE_ENV: 'test',
    DATABASE_URL: database.url,
    SQS_QUEUE_URL: QueueUrl,
  });
  try {
    const id = newId();
    await db
      .insert(outboxMessages)
      .values({ id, jobName: 'notification.dispatch', payload: { eventId: newId() } });
    await vi.waitFor(() => expect(worker.output()).toContain('"msg":"job done"'), {
      timeout: 20_000,
    });
    // The job can finish before the relay has saved that it was sent.
    await vi.waitFor(async () => {
      const [row] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
      expect(row?.sentAt).toBeInstanceOf(Date);
    });
    expect(worker.output()).toContain(`"jobId":"${id}"`);

    // The queue is now in a 20 second long poll, which must not hold this up.
    const signalled = Date.now();
    worker.child.kill('SIGTERM');

    expect(await worker.exited).toBe(0);
    expect(Date.now() - signalled).toBeLessThan(5_000);
    expect(worker.output()).toContain('"msg":"shut down"');
  } finally {
    worker.child.kill('SIGKILL');
    await worker.exited;
    await sqs.send(new DeleteQueueCommand({ QueueUrl }));
    await db.$client.end();
    await database.drop();
  }
});

it('names a missing variable, shows no values, and exits with 1', async () => {
  const worker = startWorker({ NODE_ENV: 'production', DATABASE_URL: '' });

  expect(await worker.exited).toBe(1);
  expect(worker.output()).toContain('DATABASE_URL');
  expect(worker.output()).not.toContain(env.SESSION_SECRET);
});
