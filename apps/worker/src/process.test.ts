import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import {
  createDb,
  expertProfiles,
  files,
  newId,
  outboxMessages,
  processedJobs,
  users,
} from '@aptura/db';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { jobFingerprint } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

/** Runs the real process. Only these variables reach it, so no env file can matter. */
function startWorker(
  env: Record<string, string | undefined>,
  variables: Record<string, string>,
  args: string[] = [],
) {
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

/** Loading the source is slow on a busy machine, so start a test's own time limit after this. */
async function untilStarted(worker: ReturnType<typeof startWorker>) {
  await vi.waitFor(() => expect(worker.output()).toContain('"msg":"worker started"'), {
    timeout: 30_000,
  });
}

it('drains a blocked job delivery, acknowledges it and exits on SIGTERM', async () => {
  const env = loadTestEnv();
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
  const worker = startWorker(env, {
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
      const jobName = 'profile.parse';
      const payload = { expertId, fileId };
      // Legacy parsing no longer locks the expert. Block the real delivery
      // receipt on its unique key without blocking the relay or a cleanup scan.
      await tx.insert(processedJobs).values({
        jobId: id,
        effect: '@delivery',
        fingerprint: jobFingerprint(jobName, payload),
      });
      const [blocker] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (blocker === undefined) throw new Error('Missing receipt lock holder');
      await db.insert(outboxMessages).values({ id, jobName, payload });
      await vi.waitFor(
        async () => {
          const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${blocker.pid} = ANY(pg_blocking_pids(pid))
            AND query LIKE 'insert into "processed_jobs"%'`);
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
      expect(worker.child.exitCode).toBeNull();
    });

    let code: number | null | undefined;
    void worker.exited.then((value) => {
      code = value;
    });
    await vi.waitFor(() => expect(code).toBe(0), { timeout: 10_000 });
    const output = worker.output();
    expect(output).toContain(`"jobId":"${id}"`);
    expect(output.indexOf('"msg":"job done"')).toBeGreaterThan(
      output.indexOf('"msg":"shutting down"'),
    );
    expect(output.indexOf('"msg":"shut down"')).toBeGreaterThan(output.indexOf('"msg":"job done"'));
    const [profile] = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId));
    expect(profile?.parsedCv).toBeNull();
    const [completed] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
    expect(completed?.completedAt).toBeInstanceOf(Date);
    await vi.waitFor(
      async () => {
        const { Attributes } = await sqs.send(
          new GetQueueAttributesCommand({
            QueueUrl,
            AttributeNames: [
              'ApproximateNumberOfMessagesNotVisible',
              'ApproximateNumberOfMessages',
            ],
          }),
        );
        expect(Attributes).toMatchObject({
          ApproximateNumberOfMessagesNotVisible: '0',
          ApproximateNumberOfMessages: '0',
        });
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
  const secret = 'test-only-value-with-at-least-32-characters';
  const worker = startWorker(
    {
      S3_REGION: 'us-east-1',
      S3_BUCKET: 'test-bucket',
      SQS_QUEUE_URL: 'https://queue.example.test',
      SMTP_URL: 'smtp://mail.example.test',
      EMAIL_FROM: 'test@example.test',
      API_URL: 'https://api.example.test',
      EXPERT_APP_URL: 'https://expert.example.test',
      OPS_APP_URL: 'https://ops.example.test',
      SESSION_SECRET: secret,
      SEED_PASSWORD: 'test-only-password',
    },
    { NODE_ENV: 'production', DATABASE_URL: '' },
  );

  expect(await worker.exited).toBe(1);
  expect(worker.output()).toContain('DATABASE_URL');
  expect(worker.output()).not.toContain(secret);
});

it('lists and schedules recovery without disclosing saved job payloads', async () => {
  const env = loadTestEnv();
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
      startWorker(env, { NODE_ENV: 'test', DATABASE_URL: database.url }, args);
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

it('closes a silent claim connection, keeps the monitor live and reclaims the job', async () => {
  const env = loadTestEnv();
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url);
  const pg = new URL(database.url);
  const upstreamAddress = { host: pg.hostname, port: Number(pg.port || 5432) };
  const sockets = new Set<Socket>();
  let cut: Socket | undefined;
  let monitor: Socket | undefined;
  const heldMonitorReplies: Buffer[] = [];
  let closed = false;
  const proxy = createServer((client) => {
    // Development Postgres speaks plaintext to this TCP fault fixture.
    const upstream = createConnection(upstreamAddress);
    sockets.add(client);
    sockets.add(upstream);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.once('close', () => sockets.delete(upstream));
    client.once('close', () => {
      upstream.destroy();
      sockets.delete(client);
      if (client === cut) closed = true;
    });

    let tail = '';
    client.on('data', (bytes) => {
      const text = tail + bytes.toString('latin1');
      tail = text.slice(-2048);
      if (monitor === undefined && text.includes('AS oldest_unsent_seconds')) monitor = client;
      if (
        cut === undefined &&
        text.includes('WITH due AS MATERIALIZED') &&
        text.includes('outbox_messages')
      ) {
        cut = client;
        for (const reply of heldMonitorReplies.splice(0)) monitor?.write(reply);
      }
      upstream.write(bytes);
    });
    upstream.on('data', (bytes) => {
      if (client === cut) return;
      if (client === monitor && cut === undefined) heldMonitorReplies.push(bytes);
      else client.write(bytes);
    });
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });

  const id = newId();
  await db.insert(outboxMessages).values({
    id,
    jobName: 'notification.dispatch',
    payload: { eventId: newId() },
  });
  pg.hostname = '127.0.0.1';
  pg.port = String((proxy.address() as AddressInfo).port);
  pg.searchParams.set('sslmode', 'disable');
  const worker = startWorker(env, {
    NODE_ENV: 'test',
    DATABASE_URL: pg.toString(),
    SQS_QUEUE_URL: new URL(`./nonexistent-${id}`, env.SQS_QUEUE_URL).href,
  });

  try {
    await untilStarted(worker);
    await vi.waitFor(
      () => {
        expect(cut).toBeDefined();
        expect(monitor).toBeDefined();
        expect(monitor).not.toBe(cut);
        expect(worker.output()).toContain('"msg":"outbox: state sampled"');
        expect(closed).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(worker.child.exitCode).toBeNull();

    // The lost reply may have committed its lease. Set only that row due and
    // check a subsequent claim via the database, without real queue delivery.
    const [previous] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
    expect(previous).toBeDefined();
    await db
      .update(outboxMessages)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(outboxMessages.id, id));
    await vi.waitFor(
      async () => {
        const [row] = await db.select().from(outboxMessages).where(eq(outboxMessages.id, id));
        expect(row?.attempts).toBeGreaterThan(previous?.attempts ?? 0);
      },
      { timeout: 10_000 },
    );
    worker.child.kill('SIGTERM');
    expect(await worker.exited).toBe(0);
  } finally {
    worker.child.kill('SIGKILL');
    await worker.exited;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await db.$client.end();
    await database.drop();
  }
});

it('starts another worker on the same database and takes over after a crashed lease expires', async () => {
  const env = loadTestEnv();
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url, { max: 2 });
  const sqs = new SQSClient({
    region: 'us-east-1',
    endpoint: env.SQS_ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const { QueueUrl = '' } = await sqs.send(
    new CreateQueueCommand({ QueueName: `aptura-lease-${randomUUID()}` }),
  );
  const start = () =>
    startWorker(env, { NODE_ENV: 'test', DATABASE_URL: database.url, SQS_QUEUE_URL: QueueUrl });
  let first: ReturnType<typeof start> | undefined;
  let replacement: ReturnType<typeof start> | undefined;
  const readLease = async () =>
    (
      await db.execute<{ token: string; live: boolean }>(sql`
    SELECT token, expires_at > clock_timestamp() AS live FROM recovery_leases WHERE name = 'objects.cleanup'
  `)
    )[0];
  try {
    const original = await db.transaction(async (tx) => {
      // Keep the first pass between acquisition and its first committed claim.
      await tx.execute(sql`LOCK TABLE fake_pdf_artifacts IN ACCESS EXCLUSIVE MODE`);
      first = start();
      await untilStarted(first);
      await vi.waitFor(
        async () => {
          expect(await readLease()).toMatchObject({ token: expect.any(String), live: true });
        },
        { interval: 25, timeout: 7_000 },
      );
      const held = await readLease();
      if (held === undefined) throw new Error('Worker lease disappeared before crash');
      first.child.kill('SIGKILL');
      await first.exited;
      return held.token;
    });

    replacement = start();
    const worker = replacement;
    await untilStarted(worker);
    await vi.waitFor(
      () => {
        expect(worker.output()).toMatch(
          /"hook":"objects\.cleanup","lastSuccess":null,"failures":0,"stuck":0/,
        );
      },
      { timeout: 7_000 },
    );
    expect(await readLease()).toEqual({ token: original, live: true });
    await db.execute(sql`UPDATE recovery_leases SET expires_at = clock_timestamp() - interval '1 second'
      WHERE name = 'objects.cleanup' AND token = ${original}::uuid`);
    await vi.waitFor(
      () => {
        expect(worker.output()).toMatch(
          /"hook":"objects\.cleanup","lastSuccess":[0-9]+,"failures":0,"stuck":0/,
        );
      },
      { timeout: 15_000 },
    );
    expect(await readLease()).toBeUndefined();
    worker.child.kill('SIGTERM');
    expect(await worker.exited).toBe(0);
  } finally {
    for (const worker of [first, replacement]) {
      if (worker === undefined) continue;
      worker.child.kill('SIGKILL');
      await worker.exited;
    }
    try {
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
    } finally {
      sqs.destroy();
      await db.$client.end();
      await database.drop();
    }
  }
});
