import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import {
  applications,
  applicationSteps,
  assessments,
  ExpertErasedError,
  events,
  expertProfiles,
  files,
  jobs,
  lockExpertForPersonalData,
  jobSteps,
  newId,
  outboxMessages,
  processedJobs,
  projects,
  type ApplicationStepState,
  type Db,
} from '@aptura/db';
import {
  jobFingerprint,
  SqsQueue,
  type JobHandlers,
  type JobMeta,
  type JobPayloads,
} from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { completeStubStep } from '../core/steps.js';
import { enqueueInTx, type JobInput } from '../core/jobs/outbox.js';
import { relayOnce } from '../core/jobs/relay.js';
import { defineHandlers } from '../core/jobs/handler.js';
import { buildJobHandlers } from '../job-handlers.js';
import { jobRegistry } from '../registry.js';
import { createSeams } from '../seams.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../testing/app.js';
import { insertUser, useTestDatabase } from '../testing/database.js';
import { silentLogger } from '../testing/logger.js';
import { lockRace, raceErasure, userForUpdate } from '../testing/lock-race.js';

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

  it('rejects a malformed payload before the handler runs', async () => {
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

    const failure = deliver('notification.dispatch', { eventId: newId() });
    await expect(failure).rejects.toThrow(/^job failed: Error$/);
    await expect(failure).rejects.toHaveProperty('cause', { name: 'Error' });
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
    await db
      .update(expertProfiles)
      .set({ cvFileId: fileId })
      .where(eq(expertProfiles.userId, expert.id));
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

  it('writes parser-owned data and records it once, however often it is delivered', async () => {
    const cv = await withCv();
    const jobId = randomUUID();

    await Promise.all([1, 2, 3].map(() => deliver('profile.parse', cv, jobId)));
    await deliver('profile.parse', cv, jobId);

    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: null,
      yearsExperience: null,
      skills: [],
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
      domains: [],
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

  function parseOn(db: Db, cv: { expertId: string; fileId: string }, jobId = newId()) {
    const run = buildJobHandlers({ ...target.deps, db })['profile.parse'];
    if (run === undefined) throw new Error('missing parse handler');
    return run(cv, { jobId, messageId: newId(), attempt: 1 });
  }

  async function deliveryState(jobId: string) {
    const receipts = await db
      .select()
      .from(processedJobs)
      .where(eq(processedJobs.jobId, jobId))
      .orderBy(processedJobs.effect);
    const outbox = await db.select().from(outboxMessages).where(eq(outboxMessages.id, jobId));
    return { receipts, outbox };
  }

  function obsoleteReceipts(jobId: string, cv: { expertId: string; fileId: string }) {
    return [
      {
        jobId,
        effect: '@delivery',
        fingerprint: jobFingerprint('profile.parse', cv),
        processedAt: expect.any(Date),
      },
      { jobId, effect: '@obsolete', fingerprint: null, processedAt: expect.any(Date) },
    ];
  }

  it('finishes without writing when the expert was erased before it ran', async () => {
    const cv = await withCv();
    const jobId = newId();
    await raceErasure(database, 'before', cv.expertId, (db) => parseOn(db, cv, jobId));

    const profile = await profileOf(cv.expertId);
    expect(profile).toMatchObject({ headline: null, parsedCv: null, parsedCvAt: null });
    expect(await parsedEvents(cv.expertId)).toEqual([]);
    const saved = await deliveryState(jobId);
    expect(saved).toEqual({ receipts: obsoleteReceipts(jobId, cv), outbox: [] });

    await parseOn(db, cv, jobId);
    expect(await deliveryState(jobId)).toEqual(saved);
    expect(await profileOf(cv.expertId)).toEqual(profile);
    expect(await parsedEvents(cv.expertId)).toEqual([]);
  });

  it.each(['direct', 'outbox'] as const)(
    'completes an erased-expert %s job durably',
    async (source) => {
      const cv = await withCv();
      const jobId =
        source === 'outbox'
          ? await db.transaction((tx) => enqueueInTx(tx, 'profile.parse', cv))
          : newId();
      const handler = vi.fn(() => {
        throw new ExpertErasedError(cv.expertId);
      });
      const custom = buildJobHandlers(target.deps, [
        defineHandlers({
          'notification.dispatch': () => Promise.resolve(),
          'step.completed': () => Promise.resolve(),
          'profile.parse': handler,
        }),
      ]);
      const meta = { jobId, messageId: randomUUID(), attempt: 1 };
      const initial = await deliveryState(jobId);
      await custom['profile.parse']?.(cv, meta);
      const saved = await deliveryState(jobId);
      expect(saved.receipts).toEqual(obsoleteReceipts(jobId, cv));
      if (source === 'outbox') {
        const [pending] = initial.outbox;
        expect(pending).toMatchObject({
          id: jobId,
          jobName: 'profile.parse',
          payload: cv,
          fingerprint: jobFingerprint('profile.parse', cv, 0),
          completedAt: null,
        });
        expect(saved.outbox).toEqual([{ ...pending, completedAt: expect.any(Date) }]);
      } else {
        expect(saved.outbox).toEqual([]);
      }
      await custom['profile.parse']?.(cv, { ...meta, messageId: randomUUID(), attempt: 2 });
      expect(await deliveryState(jobId)).toEqual(saved);
      expect(handler).toHaveBeenCalledTimes(1);
      expect((await profileOf(cv.expertId)).parsedCv).toBeNull();
    },
  );

  it('clears a profile parsed before erasure and ignores a subsequent delivery', async () => {
    const cv = await withCv();
    const jobId = newId();
    await raceErasure(database, 'after', cv.expertId, (db) => parseOn(db, cv, jobId), {
      inspectWriter: async (tx) => {
        const [profile] = await tx
          .select()
          .from(expertProfiles)
          .where(eq(expertProfiles.userId, cv.expertId));
        expect(profile?.parsedCv).toEqual({ stub: true });
      },
    });
    await deliver('profile.parse', cv);
    expect(await profileOf(cv.expertId)).toMatchObject({ parsedCv: null, parsedCvAt: null });
    expect(await parsedEvents(cv.expertId)).toHaveLength(1);
    expect(
      await db.select().from(processedJobs).where(eq(processedJobs.jobId, jobId)),
    ).toContainEqual(expect.objectContaining({ effect: 'profile.parse/profile.write' }));
  });

  it('ignores a confirmed CV detached before delivery', async () => {
    const cv = await withCv();
    await db
      .update(expertProfiles)
      .set({ cvFileId: null })
      .where(eq(expertProfiles.userId, cv.expertId));
    await deliver('profile.parse', cv);
    expect((await profileOf(cv.expertId)).parsedCv).toBeNull();
    expect(await parsedEvents(cv.expertId)).toEqual([]);
  });

  it.each(['detach', 'parse'] as const)(
    'rechecks a concurrent detach when %s locks first',
    async (first) => {
      const cv = await withCv();
      const parse = (db: Db) => parseOn(db, cv);
      const detach = (db: Db) =>
        db.transaction(async (tx) => {
          await lockExpertForPersonalData(tx, cv.expertId);
          await tx
            .update(expertProfiles)
            .set({ cvFileId: null })
            .where(eq(expertProfiles.userId, cv.expertId));
        });
      if (first === 'detach') {
        await lockRace(database, { first: detach, second: parse, waitsOn: userForUpdate });
      } else {
        await lockRace(database, {
          first: parse,
          pauseAfter: userForUpdate,
          second: detach,
          waitsOn: userForUpdate,
        });
      }
      expect(await profileOf(cv.expertId)).toMatchObject({
        cvFileId: null,
        parsedCv: first === 'detach' ? null : { stub: true },
      });
      expect(await parsedEvents(cv.expertId)).toHaveLength(first === 'detach' ? 0 : 1);
    },
  );

  it('preserves intentionally cleared fields on a fresh delivery', async () => {
    const cv = await withCv();
    await db
      .update(expertProfiles)
      .set({ cvFileId: cv.fileId, headline: null, skills: [] })
      .where(eq(expertProfiles.userId, cv.expertId));
    await deliver('profile.parse', cv);
    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: null,
      skills: [],
      parsedCv: { stub: true },
    });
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

  const applicationLock = /select .* from "applications" .* for update of "applications"$/i;
  const start = (step: { expertId: string; stepId: string }, connection = db) => {
    const runner = createSeams({ ...target.deps, db: connection }).stepRunners.get('assessment');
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

  it.each(['before', 'after'] as const)('orders erasure %s a stub step pass', async (when) => {
    const step = await withStep('available');
    await raceErasure(database, when, step.expertId, async (db) => {
      const pass = start(step, db);
      if (when === 'before') {
        await expect(pass).rejects.toMatchObject({ name: 'ExpertErasedError' });
      } else {
        await expect(pass).resolves.toMatchObject({ url: 'http://localhost:5173/applications' });
      }
    });
    expect((await stepRow(step.stepId)).status).toBe(when === 'before' ? 'available' : 'passed');
    expect(await completions(step.stepId)).toHaveLength(when === 'before' ? 0 : 1);
  });

  it('saves the pass and notification together and ignores late legacy delivery', async () => {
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
    expect((await stepRow(step.stepId)).status).toBe('passed');
    const queued = await db.select().from(outboxMessages);
    expect(
      queued.filter((row) => (row.payload as { eventId: string }).eventId === event?.id),
    ).toMatchObject([{ jobName: 'notification.dispatch' }]);
    if (event === undefined) throw new Error('missing completion');
    const run = (handlers as Record<string, (p: unknown, meta: JobMeta) => Promise<void>>)[
      'step.completed'
    ];
    const meta = { jobId: newId(), messageId: newId(), attempt: 1 };
    await run?.({ eventId: event.id }, meta);
    await run?.({ eventId: event.id }, meta);

    expect(await stepRow(step.stepId)).toMatchObject({ status: 'passed', score: 100 });
  });

  it('completes concurrent starts once, with only one notification job', async () => {
    const step = await withStep('available');
    const run = (db: Db) => start(step, db);
    await lockRace(database, {
      first: run,
      pauseAfter: applicationLock,
      second: run,
      waitsOn: userForUpdate,
    });
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'passed', score: 100 });
    const [event, duplicate] = await completions(step.stepId);
    expect(event).toBeDefined();
    expect(duplicate).toBeUndefined();
    expect(
      (await db.select().from(outboxMessages)).filter(
        (row) =>
          row.jobName === 'notification.dispatch' &&
          (row.payload as { eventId: string }).eventId === event?.id,
      ),
    ).toHaveLength(1);
  });

  it('rolls the step and event back if notification enqueue fails', async () => {
    const step = await withStep('available');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('aptura.test_step_id', ${step.stepId}, true)`);
        await tx.execute(sql`
          CREATE FUNCTION pg_temp.reject_notification() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.job_name = 'notification.dispatch' THEN
              IF NOT EXISTS (
                SELECT 1 FROM application_steps
                WHERE id = current_setting('aptura.test_step_id')::uuid AND status = 'passed'
              ) THEN
                RAISE EXCEPTION 'step must pass before enqueue';
              END IF;
              RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'test_no_notification',
                MESSAGE = 'test notification rejection';
            END IF;
            RETURN NEW;
          END;
          $$
        `);
        await tx.execute(sql`
          CREATE TRIGGER test_no_notification BEFORE INSERT ON outbox_messages
          FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_notification()
        `);
        await completeStubStep(tx, {
          applicationStepId: step.stepId,
          expertId: step.expertId,
          kind: 'assessment',
        });
      }),
    ).rejects.toMatchObject({ cause: { constraint_name: 'test_no_notification' } });
    expect((await stepRow(step.stepId)).status).toBe('available');
    expect(await completions(step.stepId)).toEqual([]);
  });

  it.each(['close', 'start'] as const)(
    'orders a step start when %s locks the application first',
    async (first) => {
      const step = await withStep('available');
      const close = (db: Db) =>
        db.transaction(async (tx) => {
          await tx
            .update(applications)
            .set({ status: 'withdrawn', withdrawnAt: new Date() })
            .where(eq(applications.id, step.applicationId));
        });
      const run = (db: Db) => start(step, db);
      if (first === 'close') {
        await lockRace(database, { first: close, second: run, waitsOn: applicationLock });
      } else {
        await lockRace(database, {
          first: run,
          pauseAfter: applicationLock,
          second: close,
          waitsOn: /update "applications" set "status" = /i,
        });
      }

      const [application] = await db
        .select()
        .from(applications)
        .where(eq(applications.id, step.applicationId));
      expect(application?.status).toBe('withdrawn');
      expect((await stepRow(step.stepId)).status).toBe(first === 'close' ? 'available' : 'passed');
      expect(await completions(step.stepId)).toHaveLength(first === 'close' ? 0 : 1);
    },
  );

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
  it('redrives an invalid payload to the real queue DLQ', async () => {
    const sqs = new SQSClient({
      region: 'us-east-1',
      endpoint: target.deps.env.SQS_ENDPOINT,
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    const dead = await sqs.send(
      new CreateQueueCommand({ QueueName: `aptura-invalid-dlq-${randomUUID()}` }),
    );
    if (dead.QueueUrl === undefined) throw new Error('no DLQ URL');
    const deadUrl = dead.QueueUrl;
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: deadUrl, AttributeNames: ['QueueArn'] }),
    );
    const { QueueUrl } = await sqs.send(
      new CreateQueueCommand({
        QueueName: `aptura-invalid-${randomUUID()}`,
        Attributes: {
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: Attributes?.QueueArn,
            maxReceiveCount: 2,
          }),
          VisibilityTimeout: '1',
        },
      }),
    );
    if (QueueUrl === undefined) throw new Error('no source queue URL');
    const queue = new SqsQueue({
      env: { ...target.deps.env, SQS_QUEUE_URL: QueueUrl },
      waitTimeSeconds: 1,
      logger: { warn: () => undefined, error: () => undefined },
    });
    const stop = new AbortController();
    const running = queue.consume(handlers, stop.signal);
    try {
      await queue.enqueue('notification.dispatch', { eventId: 'invalid' });
      let body: string | undefined;
      await vi.waitFor(
        async () => {
          if (body !== undefined) return;
          const result = await sqs.send(
            new ReceiveMessageCommand({ QueueUrl: deadUrl, WaitTimeSeconds: 1 }),
          );
          body = result.Messages?.[0]?.Body;
          expect(body).toBeDefined();
        },
        { timeout: 15_000 },
      );
      expect(body).toContain('"eventId":"invalid"');
    } finally {
      stop.abort();
      await running;
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
      await sqs.send(new DeleteQueueCommand({ QueueUrl: deadUrl }));
      sqs.destroy();
    }
  });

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
      await db
        .update(expertProfiles)
        .set({ cvFileId: fileId })
        .where(eq(expertProfiles.userId, expert.id));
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
        .where(
          and(
            eq(processedJobs.jobId, jobId),
            eq(processedJobs.effect, 'profile.parse/profile.write'),
          ),
        );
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
