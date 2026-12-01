import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createDb, expertProfiles, files, newId, outboxMessages, users } from '@aptura/db';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

const env = loadTestEnv();

/** Runs the real process. Only these variables reach it, so no env file can matter. */
function startWorker(variables: Record<string, string>, args: string[] = []) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts', ...args], {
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
  const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
  return { child, exited, output: () => output };
}

it('drains a blocked handler, acknowledges its delivery and exits on SIGTERM', async () => {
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
    const [id, expertId, fileId] = [newId(), newId(), newId()];
    await db.insert(users).values({
      id: expertId,
      email: `${expertId}@example.test`,
      role: 'expert',
      fullName: 'Test Expert',
      passwordHash: 'test-only',
    });
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expertId,
      kind: 'cv',
      storageKey: `cv/${fileId}`,
      sizeBytes: 1,
      contentType: 'application/pdf',
      uploadedAt: new Date(),
    });
    await db
      .update(expertProfiles)
      .set({ cvFileId: fileId })
      .where(eq(expertProfiles.userId, expertId));

    await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, expertId)).for('update');
      await db
        .insert(outboxMessages)
        .values({ id, jobName: 'profile.parse', payload: { expertId, fileId } });
      await vi.waitFor(
        async () => {
          const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%for update%'`);
          expect(waiting).toHaveLength(1);
          const [row] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
          expect(row?.sentAt).toBeInstanceOf(Date);
          expect(row?.completedAt).toBeNull();
        },
        { timeout: 20_000 },
      );

      worker.child.kill('SIGTERM');
      await vi.waitFor(() => expect(worker.output()).toContain('"msg":"shutting down"'), {
        timeout: 5_000,
      });
      expect(worker.output()).not.toContain('"msg":"job done"');
    });

    let code: number | null | undefined;
    void worker.exited.then((value) => {
      code = value;
    });
    await vi.waitFor(() => expect(code).toBe(0), { timeout: 10_000 });
    expect(worker.output()).toContain(`"jobId":"${id}"`);
    expect(worker.output()).toContain('"msg":"shut down"');
    const [profile] = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId));
    expect(profile?.parsedCv).toEqual({ stub: true });
    await vi.waitFor(
      async () => {
        const { Attributes } = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: ['ApproximateNumberOfMessagesNotVisible'],
          }),
        );
        expect(Attributes?.ApproximateNumberOfMessagesNotVisible).toBe('0');
      },
      { timeout: 5_000 },
    );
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

it('lists and schedules recovery without disclosing saved job payloads', async () => {
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url);
  try {
    const [id, eventId] = [newId(), newId()];
    await db.insert(outboxMessages).values({
      id,
      jobName: 'notification.dispatch',
      payload: { eventId },
      sentAt: new Date(),
    });
    const run = (args: string[]) =>
      startWorker({ NODE_ENV: 'test', DATABASE_URL: database.url }, args);
    const list = run(['list-recoverable']);
    expect(await list.exited).toBe(0);
    expect(JSON.parse(list.output())).toEqual([{ id, state: 'sent_unresolved' }]);
    expect(list.output()).not.toContain(eventId);
    const replay = run(['replay-job', id]);
    expect(await replay.exited).toBe(0);
    expect(replay.output()).not.toContain(eventId);
    const [row] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
    expect(row?.sentAt).toBeNull();
    await db
      .update(outboxMessages)
      .set({ completedAt: new Date() })
      .where(eq(outboxMessages.id, id));
    const completed = run(['replay-job', id]);
    expect(await completed.exited).toBe(1);
    expect(completed.output()).toContain('Job unavailable for replay.');
  } finally {
    await db.$client.end();
    await database.drop();
  }
});
