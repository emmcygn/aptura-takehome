import { randomUUID } from 'node:crypto';
import { CreateQueueCommand, DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  applications,
  applicationSteps,
  assessments,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  files,
  jobs,
  jobSteps,
  newId,
  outboxMessages,
  processedJobs,
  projects,
  type ApplicationStepState,
  type Db,
} from '@aptura/db';
import { SqsQueue, type JobHandlers, type JobMeta, type JobPayloads } from '@aptura/ports';
import { and, eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueInTx, type JobInput } from '../core/jobs/outbox.js';
import { relayOnce } from '../core/jobs/relay.js';
import { defineHandlers } from '../core/jobs/handler.js';
import { buildJobHandlers } from '../job-handlers.js';
import { jobRegistry } from '../registry.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../testing/app.js';
import { insertUser, useTestDatabase } from '../testing/database.js';
import { silentLogger } from '../testing/logger.js';

const database = useTestDatabase();
let db: Db;
let target: TestApp;
let handlers: JobHandlers;
let ops: { id: string };

beforeAll(async () => {
  db = database.db;
  ops = await insertUser(db, 'ops');
});

beforeEach(() => {
  target = createTestApp(db);
  handlers = buildJobHandlers(target.deps);
});

/** Delivers a job to its real handler, as the queue would. */
async function deliver<Name extends keyof JobPayloads>(
  name: Name,
  payload: JobPayloads[Name],
  jobId: string = randomUUID(),
): Promise<void> {
  const meta: JobMeta = { jobId, messageId: randomUUID(), attempt: 1 };
  await handlers[name]?.(payload, meta);
}

describe('job handlers', () => {
  it('there is exactly one for every registered job, checked at start-up', () => {
    expect(Object.keys(handlers).sort()).toEqual([...jobRegistry.keys()].sort());

    const one = defineHandlers({ 'notification.dispatch': () => Promise.resolve() });
    expect(() => buildJobHandlers(target.deps, [one])).toThrow(/has no handler/);
    expect(() => buildJobHandlers(target.deps, [one, one])).toThrow(/defined twice/);
  });

  it('refuse a payload that does not match, so the job ends in the dead-letter queue', async () => {
    const bad = { eventId: 'not-an-id' };

    await expect(deliver('notification.dispatch', bad)).rejects.toThrow(
      'job failed: InvalidPayloadError',
    );
  });

  it('do not let the message of an error out', async () => {
    const failing = defineHandlers({
      'notification.dispatch': () => Promise.reject(new Error('Ines Castillo')),
      'profile.parse': () => Promise.resolve(),
      'step.completed': () => Promise.resolve(),
    });
    handlers = buildJobHandlers(target.deps, [failing]);

    await expect(deliver('notification.dispatch', { eventId: newId() })).rejects.toThrow(
      /^job failed: Error$/,
    );
  });

  it('the payload types of the ports package and of the registry agree', () => {
    const parse: JobPayloads['profile.parse'] = { expertId: '', fileId: '' };
    const dispatch: JobPayloads['notification.dispatch'] = { eventId: '' };

    const registered: [JobInput<'profile.parse'>, JobInput<'notification.dispatch'>] = [
      parse,
      dispatch,
    ];
    expect(registered).toHaveLength(2);
  });
});

describe('profile.parse stub', () => {
  async function withCv() {
    const expert = await insertUser(db, 'expert');
    const fileId = newId();
    await db.insert(files).values({
      id: fileId,
      ownerUserId: expert.id,
      kind: 'cv',
      storageKey: `cv/${expert.id}/${fileId}`,
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedAt: new Date(),
    });
    return { expertId: expert.id, fileId };
  }

  async function profileOf(expertId: string) {
    const [row] = await db.select().from(expertProfiles).where(eq(expertProfiles.userId, expertId));
    if (row === undefined) throw new Error('no profile');
    return row;
  }

  const parsedEvents = (expertId: string) =>
    db
      .select()
      .from(events)
      .where(and(eq(events.expertId, expertId), eq(events.type, 'profile.parsed')));

  it('fills an empty profile and records it once, however often it is delivered', async () => {
    const cv = await withCv();
    const jobId = randomUUID();

    await Promise.all([1, 2, 3].map(() => deliver('profile.parse', cv, jobId)));
    await deliver('profile.parse', cv, jobId);

    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: 'Senior data engineer',
      yearsExperience: 10,
      skills: ['python', 'sql'],
      parsedCv: { stub: true },
    });
    expect(await parsedEvents(cv.expertId)).toMatchObject([
      { actorRole: 'system', payload: { fileId: cv.fileId } },
    ]);
  });

  it("keeps the expert's own edits, also those made after a first parse", async () => {
    const cv = await withCv();
    await db
      .update(expertProfiles)
      .set({ headline: 'My own headline', skills: ['rust'] })
      .where(eq(expertProfiles.userId, cv.expertId));
    await deliver('profile.parse', cv);
    await db
      .update(expertProfiles)
      .set({ summary: 'My own summary' })
      .where(eq(expertProfiles.userId, cv.expertId));
    await deliver('profile.parse', cv);

    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: 'My own headline',
      skills: ['rust'],
      summary: 'My own summary',
      domains: ['data engineering'],
    });
  });

  it('fills nothing once the details are complete, but still saves the parsed CV', async () => {
    const cv = await withCv();
    await db
      .update(expertProfiles)
      .set({ detailsCompletedAt: new Date() })
      .where(eq(expertProfiles.userId, cv.expertId));

    await deliver('profile.parse', cv);

    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: null,
      yearsExperience: null,
      skills: [],
      parsedCv: { stub: true },
    });
  });

  it('finishes without writing when the expert was erased before it ran', async () => {
    const cv = await withCv();
    await db.transaction((tx) => eraseExpertPersonalData(tx, cv.expertId, { actorUserId: null }));

    await deliver('profile.parse', cv);

    expect(await profileOf(cv.expertId)).toMatchObject({ headline: null, parsedCv: null });
    expect(await parsedEvents(cv.expertId)).toEqual([]);
  });

  it("ignores an older CV, a file that is not uploaded, and someone else's CV", async () => {
    const [older, pending, other] = [await withCv(), await withCv(), await withCv()];
    const newer = newId();
    await db.insert(files).values({
      id: newer,
      ownerUserId: older.expertId,
      kind: 'cv',
      storageKey: `cv/${newer}`,
      contentType: 'application/pdf',
      sizeBytes: 1,
      uploadedAt: new Date(),
    });
    await db
      .update(expertProfiles)
      .set({ cvFileId: newer })
      .where(eq(expertProfiles.userId, older.expertId));
    await db.update(files).set({ uploadedAt: null }).where(eq(files.id, pending.fileId));

    await deliver('profile.parse', older);
    await deliver('profile.parse', pending);
    await deliver('profile.parse', { expertId: other.expertId, fileId: older.fileId });

    for (const { expertId } of [older, pending, other]) {
      expect((await profileOf(expertId)).parsedCv).toBeNull();
    }
  });
});

describe('assessment step stub', () => {
  async function withStep(status: ApplicationStepState) {
    const expert = await insertUser(db, 'expert');
    const [assessmentId, jobId, jobStepId] = [newId(), newId(), newId()];
    const [applicationId, stepId] = [newId(), newId()];
    await db
      .insert(assessments)
      .values({ id: assessmentId, kind: 'quiz', title: 'SQL', createdBy: ops.id });
    await db
      .insert(jobs)
      .values({ id: jobId, title: 'Engineer', description: 'Build.', createdBy: ops.id });
    await db
      .insert(jobSteps)
      .values({ id: jobStepId, jobId, position: 1, kind: 'assessment', assessmentId });
    await db.insert(applications).values({ id: applicationId, expertId: expert.id, jobId });
    await db
      .insert(applicationSteps)
      .values({ id: stepId, applicationId, jobId, jobStepId, status });
    return { expertId: expert.id, applicationId, stepId };
  }

  const start = (step: { expertId: string; stepId: string }) => {
    const runner = target.deps.seams.stepRunners.get('assessment');
    if (runner === undefined) throw new Error('no assessment runner');
    return runner.start({ applicationStepId: step.stepId, expertId: step.expertId });
  };

  async function stepRow(id: string) {
    const [row] = await db.select().from(applicationSteps).where(eq(applicationSteps.id, id));
    if (row === undefined) throw new Error('no step');
    return row;
  }

  const completions = (stepId: string) =>
    db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, stepId), eq(events.type, 'step.completed')));

  it('reports a pass at once, and the step engine stub saves it', async () => {
    const step = await withStep('available');

    expect((await start(step)).url).toBe('http://localhost:5173/applications');

    const [event] = await completions(step.stepId);
    expect(event).toMatchObject({
      expertId: step.expertId,
      payload: {
        applicationId: step.applicationId,
        kind: 'assessment',
        passed: true,
        score: 100,
      },
    });
    // The runner only reports. Changing the step is the engine's job.
    expect((await stepRow(step.stepId)).status).toBe('available');
    const queued = await db.select().from(outboxMessages);
    const job = queued.find(
      (row) =>
        row.jobName === 'step.completed' &&
        (row.payload as { eventId: string }).eventId === event?.id,
    );
    const run = (handlers as Record<string, (p: unknown, meta: JobMeta) => Promise<void>>)[
      'step.completed'
    ];
    const meta = { jobId: job?.id ?? '', messageId: 'm', attempt: 1 };
    await run?.(job?.payload, meta);
    await run?.(job?.payload, meta);

    expect(await stepRow(step.stepId)).toMatchObject({ status: 'passed', score: 100 });
  });

  it('refuses a locked step, and reports nothing for a finished one', async () => {
    const locked = await withStep('locked');
    const failed = await withStep('failed');

    await expect(start(locked)).rejects.toMatchObject({ reason: 'step_locked' });
    await start(failed);

    expect(await completions(locked.stepId)).toEqual([]);
    expect(await completions(failed.stepId)).toEqual([]);
  });

  it("does not start another expert's step", async () => {
    const step = await withStep('available');
    const other = await insertUser(db, 'expert');

    await expect(start({ ...step, expertId: other.id })).rejects.toMatchObject({
      reason: 'step_not_found',
    });
  });
});

describe('matching stub', () => {
  it('ranks active experts by sign-up date, for ops only', async () => {
    const projectId = newId();
    await db.insert(projects).values({ id: projectId, name: 'Atlas', createdBy: ops.id });
    const [first, second, blocked] = [
      await insertUser(db, 'expert'),
      await insertUser(db, 'expert'),
      await insertUser(db, 'expert'),
    ];
    await db
      .update(expertProfiles)
      .set({ poolStatus: 'blocked' })
      .where(eq(expertProfiles.userId, blocked.id));
    const account = await insertAccount(db, 'ops');
    const browser = new TestBrowser(target);
    await browser.signIn('ops', account.email);

    const rank = (input: Record<string, unknown>) =>
      browser.query<{ expertId: string; score: number; reasons: { label: string }[] }[]>(
        'ops',
        'matching.rank',
        input,
      );
    const ranked = (await rank({ projectId, limit: 100 })).data ?? [];

    const ids = ranked.map((row) => row.expertId);
    expect(ids.indexOf(first.id)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(first.id)).toBeLessThan(ids.indexOf(second.id));
    expect(ids).not.toContain(blocked.id);
    expect(ranked[0]?.reasons[0]?.label).toBe('stub');
    expect((await rank({ projectId, limit: 1 })).data).toHaveLength(1);
    expect((await rank({ projectId: newId() })).error?.data.reason).toBe('project_not_found');
  });
});

describe('with ElasticMQ', () => {
  it('a job sent twice by the relay is applied once by the worker', async () => {
    const client = new SQSClient({
      region: 'us-east-1',
      endpoint: target.deps.env.SQS_ENDPOINT,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    const { QueueUrl } = await client.send(
      new CreateQueueCommand({ QueueName: `aptura-t5-${randomUUID()}` }),
    );
    if (QueueUrl === undefined) throw new Error('no queue url');
    const stop = new AbortController();
    try {
      const queue = new SqsQueue({
        env: { ...target.deps.env, SQS_QUEUE_URL: QueueUrl },
        waitTimeSeconds: 1,
        logger: { warn: () => undefined, error: () => undefined },
      });
      await db.delete(outboxMessages);
      const expert = await insertUser(db, 'expert');
      const fileId = newId();
      await db.insert(files).values({
        id: fileId,
        ownerUserId: expert.id,
        kind: 'cv',
        storageKey: `cv/${fileId}`,
        contentType: 'application/pdf',
        sizeBytes: 1,
        uploadedAt: new Date(),
      });
      const jobId = await db.transaction((tx) =>
        enqueueInTx(tx, 'profile.parse', { expertId: expert.id, fileId }),
      );
      const relay = { db, queue, log: silentLogger };
      expect(await relayOnce(relay)).toEqual({ claimed: 1, sent: 1 });
      // As if the relay had crashed before it could mark the row as sent.
      await db.update(outboxMessages).set({ sentAt: null, nextAttemptAt: new Date(0) });
      expect(await relayOnce(relay)).toEqual({ claimed: 1, sent: 1 });

      const deliveries: JobMeta[] = [];
      const parse = handlers['profile.parse'];
      const consuming = queue.consume(
        {
          ...handlers,
          'profile.parse': async (payload, meta) => {
            await parse?.(payload, meta);
            deliveries.push(meta);
          },
        },
        stop.signal,
      );
      await vi.waitFor(() => expect(deliveries.length).toBe(2), { timeout: 15_000 });
      stop.abort();
      await consuming;

      expect(deliveries.map((meta) => meta.jobId)).toEqual([jobId, jobId]);
      expect(deliveries[0]?.messageId).not.toBe(deliveries[1]?.messageId);
      const applied = await db
        .select()
        .from(processedJobs)
        .where(eq(processedJobs.jobId, jobId ?? ''));
      expect(applied).toHaveLength(1);
      const parsed = await db
        .select()
        .from(events)
        .where(and(eq(events.expertId, expert.id), eq(events.type, 'profile.parsed')));
      expect(parsed).toHaveLength(1);
    } finally {
      stop.abort();
      await client.send(new DeleteQueueCommand({ QueueUrl }));
    }
  });
});
