import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assessmentAttempts,
  assessmentVersions,
  expertStepResults,
  ExpertErasedError,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  files,
  jobs,
  jobSteps,
  newId,
  notifications,
  outboxMessages,
  processedJobs,
  users,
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
import { getPracticePage, startPractice, updatePractice } from './assessments/practice.js';
import { voidAndQueueAttempt } from './applications/change.js';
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
      'assessment.mark_attempt': () => Promise.resolve(),
      'pipeline.reconcile_attempt': () => Promise.resolve(),
      'pipeline.cleanup_provider': () => Promise.resolve(),
      'outreach.resolve_identities': () => Promise.resolve(),
      'outreach.deliver_email': () => Promise.resolve(),
      'outreach.import_intake_record': () => Promise.resolve(),
      'outreach.sequence_tick': () => Promise.resolve(),
      'outreach.send_sequence_step': () => Promise.resolve(),
      'outreach.send_template_test': () => Promise.resolve(),
      'payouts.send_payout': () => Promise.resolve(),
      'payouts.check_payout': () => Promise.resolve(),
      'payouts.bulk_pay': () => Promise.resolve(),
      'email.send': () => Promise.resolve(),
      'quality.recompute_review': () => Promise.resolve(),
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

describe('legacy profile.parse deliveries', () => {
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

  it('completes one delivery without writing profile facts or emitting an event', async () => {
    const cv = await withCv();
    const jobId = randomUUID();

    await Promise.all([1, 2, 3].map(() => deliver('profile.parse', cv, jobId)));
    await deliver('profile.parse', cv, jobId);

    expect(await profileOf(cv.expertId)).toMatchObject({
      headline: null,
      yearsExperience: null,
      skills: [],
      parsedCv: null,
      parsedCvAt: null,
    });
    expect(await parsedEvents(cv.expertId)).toEqual([]);
    expect((await deliveryState(jobId)).receipts.map(({ effect }) => effect)).toEqual([
      '@delivery',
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

  it('leaves completed details and parse fields untouched', async () => {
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
      parsedCv: null,
      parsedCvAt: null,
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
    await db.transaction((tx) => eraseExpertPersonalData(tx, cv.expertId, { actorUserId: null }));
    await parseOn(db, cv, jobId);

    const profile = await profileOf(cv.expertId);
    expect(profile).toMatchObject({ headline: null, parsedCv: null, parsedCvAt: null });
    expect(await parsedEvents(cv.expertId)).toEqual([]);
    const saved = await deliveryState(jobId);
    expect(saved).toEqual({ receipts: obsoleteReceipts(jobId, cv).slice(0, 1), outbox: [] });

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
          'assessment.mark_attempt': () => Promise.resolve(),
          'pipeline.reconcile_attempt': () => Promise.resolve(),
          'pipeline.cleanup_provider': () => Promise.resolve(),
          'outreach.resolve_identities': () => Promise.resolve(),
          'outreach.deliver_email': () => Promise.resolve(),
          'outreach.import_intake_record': () => Promise.resolve(),
          'outreach.sequence_tick': () => Promise.resolve(),
          'outreach.send_sequence_step': () => Promise.resolve(),
          'outreach.send_template_test': () => Promise.resolve(),
          'payouts.send_payout': () => Promise.resolve(),
          'payouts.check_payout': () => Promise.resolve(),
          'payouts.bulk_pay': () => Promise.resolve(),
          'email.send': () => Promise.resolve(),
          'quality.recompute_review': () => Promise.resolve(),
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

  it('preserves saved parse data until erasure and leaves it erased after a late delivery', async () => {
    const cv = await withCv();
    const parsedCv = { summary: 'Saved profile from a real parser' };
    const parsedCvAt = new Date();
    await db
      .update(expertProfiles)
      .set({ parsedCv, parsedCvAt })
      .where(eq(expertProfiles.userId, cv.expertId));
    await deliver('profile.parse', cv);
    expect(await profileOf(cv.expertId)).toMatchObject({ parsedCv, parsedCvAt });

    await db.transaction((tx) => eraseExpertPersonalData(tx, cv.expertId, { actorUserId: null }));
    await deliver('profile.parse', cv);
    expect(await profileOf(cv.expertId)).toMatchObject({ parsedCv: null, parsedCvAt: null });
    expect(await parsedEvents(cv.expertId)).toEqual([]);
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
      parsedCv: null,
      parsedCvAt: null,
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

async function withPracticeStep(
  status: ApplicationStepState = 'available',
  existingExpert?: { id: string; email: string },
) {
  const expert = existingExpert ?? (await insertAccount(db, 'expert'));
  const [assessmentId, versionId, jobId, jobStepId, applicationId, stepId] = [
    newId(),
    newId(),
    newId(),
    newId(),
    newId(),
    newId(),
  ];
  await db.insert(assessments).values({
    id: assessmentId,
    status: 'active',
    kind: 'quiz',
    title: 'Practice SQL',
    createdBy: ops.id,
  });
  await db.insert(assessmentVersions).values({
    id: versionId,
    assessmentId,
    version: 1,
    publishedAt: new Date(),
    passScore: 70,
    timeLimitSeconds: 120,
    maxAttempts: 2,
    resultValidDays: 1,
    createdBy: ops.id,
    content: {
      questions: [
        { id: 'q1', prompt: 'Choose the second option', options: ['One', 'Two'], answer: 1 },
      ],
    },
  });
  await db
    .insert(jobs)
    .values({ id: jobId, title: 'Engineer', description: 'Build.', createdBy: ops.id });
  await db
    .insert(jobSteps)
    .values({ id: jobStepId, jobId, position: 1, kind: 'assessment', assessmentId });
  await db.insert(applications).values({
    id: applicationId,
    expertId: expert.id,
    jobId,
    status: 'submitted',
    submittedAt: new Date(),
  });
  await db.insert(applicationSteps).values({ id: stepId, applicationId, jobId, jobStepId, status });
  return {
    expertId: expert.id,
    applicationId,
    stepId,
    assessmentId,
    versionId,
    email: expert.email,
    input: { kind: 'application_step' as const, applicationStepId: stepId },
  };
}

type PracticeFixture = Awaited<ReturnType<typeof withPracticeStep>>;
const practiceDeps = (connection: Db) => ({ ...target.deps, db: connection });
const start = (step: PracticeFixture, connection = db) =>
  startPractice(practiceDeps(connection), step.expertId, step.input);
const save = (step: PracticeFixture, attemptId: string, connection = db, answer = 1) =>
  updatePractice(practiceDeps(connection), step.expertId, attemptId, {
    kind: 'save',
    revision: 0,
    answers: { q1: answer },
  });
const handIn = (step: PracticeFixture, attemptId: string, connection = db, revision = 1) =>
  updatePractice(practiceDeps(connection), step.expertId, attemptId, { kind: 'submit', revision });
const stepRow = async (id: string) => {
  const [row] = await db.select().from(applicationSteps).where(eq(applicationSteps.id, id));
  return row;
};
const completions = (stepId: string) =>
  db
    .select()
    .from(events)
    .where(and(eq(events.subjectId, stepId), eq(events.type, 'step.completed')));
const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
const applicationForNoKeyUpdate = /select .* from "applications" .* for no key update$/i;
const stepForNoKeyUpdate = /select .* from "application_steps" .* for no key update$/i;
const attemptForNoKeyUpdate = /select .* from "assessment_attempts" .* for no key update$/i;

async function begin(step: PracticeFixture) {
  const page = await start(step);
  if (page.attempt === null) throw new Error('Missing saved practice attempt');
  return page.attempt.id;
}

// The practice routes are off. These tests call its old service directly, which
// is only kept for them. The quiz that experts take is in quiz-delivery.test.ts.
describe('saved practice quiz', () => {
  it('opens without changing the step or creating an attempt, and never sends the key or score', async () => {
    const step = await withPracticeStep();
    const browser = new TestBrowser(target);
    await browser.signIn('expert', step.email);
    const page = await browser.mutate('expert', 'assessments.delivery.getStart', {
      target: step.input,
    });
    expect(page.data).toMatchObject({
      state: { status: 'ready' },
      latestAttemptId: null,
      assessment: { timeLimitWithExtraSeconds: 120, attemptsLeft: 2 },
    });
    expect(page.raw).not.toMatch(/"answer"|"score"|correct|finalScore/);
    const runner = createSeams(target.deps).stepRunners.get('assessment');
    expect(
      (await runner?.start({ applicationStepId: step.stepId, expertId: step.expertId }))?.url,
    ).toContain(`/assessments/start/step/${step.stepId}`);
    expect(
      await db
        .select()
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.expertId, step.expertId)),
    ).toEqual([]);
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'available', score: null });
    const pageAfterStart = await start(step);
    expect(pageAfterStart.attempt?.questions).toEqual([
      { id: 'q1', prompt: 'Choose the second option', options: ['One', 'Two'] },
    ]);
    expect(JSON.stringify(pageAfterStart)).not.toMatch(/"answer"|"score"|passScore|finalScore/);
    if (pageAfterStart.attempt === null) throw new Error('Missing attempt');
    await save(step, pageAfterStart.attempt.id);
    const result = await handIn(step, pageAfterStart.attempt.id);
    expect(result.attempt.state).toBe('passed');
    expect(JSON.stringify(result)).not.toMatch(/"score"|passScore|finalScore/);
  });

  it('serializes duplicate Start on the expert row and resumes the same attempt', async () => {
    const step = await withPracticeStep();
    const run = (connection: Db) => start(step, connection);
    const [a, b] = await lockRace(database, {
      first: run,
      pauseAfter: userForNoKeyUpdate,
      userId: step.expertId,
      second: run,
      waitsOn: userForNoKeyUpdate,
    });
    expect(a.attempt?.id).toBeDefined();
    expect(b.attempt?.id).toBe(a.attempt?.id);
    expect(
      await db
        .select()
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.expertId, step.expertId)),
    ).toHaveLength(1);
  });

  it('waits on the saved attempt row before resuming Start', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    const [, resumed] = await lockRace(database, {
      first: (connection) =>
        connection.transaction(async (tx) => {
          await tx
            .select({ id: assessmentAttempts.id })
            .from(assessmentAttempts)
            .where(eq(assessmentAttempts.id, id))
            .for('no key update');
        }),
      second: (connection) => start(step, connection),
      waitsOn: attemptForNoKeyUpdate,
    });
    expect(resumed.attempt).toMatchObject({ id, state: 'open' });
  });

  it('commits a grade and only one set of events despite lost or repeated save and hand-in replies', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    expect((await save(step, id)).attempt.revision).toBe(1);
    expect((await save(step, id)).attempt.revision).toBe(1);
    expect((await save(step, id, db, 0)).outcome).toBe('conflict');
    expect((await handIn(step, id)).attempt.state).toBe('passed');
    expect(await handIn(step, id)).toMatchObject({
      outcome: 'closed',
      attempt: { state: 'passed' },
    });
    const jobs = (await db.select().from(outboxMessages)).filter(
      (row) =>
        row.jobName === 'pipeline.reconcile_attempt' &&
        JSON.stringify(row.payload) === JSON.stringify({ attemptId: id }),
    );
    expect(jobs).toHaveLength(4);
    expect(new Set(jobs.map(({ mutationKeyHash }) => mutationKeyHash)).size).toBe(4);
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'available' });
    for (const row of [...jobs].reverse())
      await deliver('pipeline.reconcile_attempt', { attemptId: id }, row.id);
    expect(await stepRow(step.stepId)).toMatchObject({
      status: 'passed',
      resultAttemptId: id,
      score: 100,
    });
    const [event] = await completions(step.stepId);
    expect(event?.payload).toMatchObject({ attemptId: id, passed: true, endReason: 'handed_in' });
    const legacy = { eventId: newId() };
    const legacyId = await db.transaction((tx) => enqueueInTx(tx, 'step.completed', legacy));
    await deliver('step.completed', legacy, legacyId);
    const [legacyJob] = await db
      .select()
      .from(outboxMessages)
      .where(eq(outboxMessages.id, legacyId));
    expect(legacyJob?.completedAt).toBeInstanceOf(Date);
    expect(await completions(step.stepId)).toHaveLength(1);
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'passed', resultAttemptId: id });
  });

  it('rolls back the step and completion when the notification outbox write fails', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    await save(step, id);
    await handIn(step, id);
    const reject = db.$client;
    try {
      await reject`CREATE FUNCTION public.reject_practice_notice() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.job_name = 'notification.dispatch' THEN
            IF NOT EXISTS (
              SELECT 1 FROM application_steps s JOIN events e ON e.subject_id = s.id
              WHERE e.id = (NEW.payload ->> 'eventId')::uuid AND s.status = 'passed'
            ) THEN
              RAISE EXCEPTION 'step must pass before enqueue';
            END IF;
            RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'test_no_notification', MESSAGE = 'test notification rejection';
          END IF;
          RETURN NEW;
        END;
      $$`;
      await reject`CREATE TRIGGER test_no_notification BEFORE INSERT ON outbox_messages
        FOR EACH ROW EXECUTE FUNCTION public.reject_practice_notice()`;
      await expect(deliver('pipeline.reconcile_attempt', { attemptId: id })).rejects.toThrow(
        /job failed/,
      );
      expect(await stepRow(step.stepId)).toMatchObject({
        status: 'available',
        resultAttemptId: null,
      });
      expect(await completions(step.stepId)).toEqual([]);
    } finally {
      await reject`DROP TRIGGER IF EXISTS test_no_notification ON outbox_messages`;
      await reject`DROP FUNCTION IF EXISTS public.reject_practice_notice()`;
    }
  });

  it.each(['start', 'save', 'submit'] as const)(
    'orders erasure before %s on the expert lock',
    async (command) => {
      const step = await withPracticeStep();
      const id = command === 'start' ? '' : await begin(step);
      if (command === 'submit') await save(step, id);
      const run = (connection: Db) =>
        command === 'start'
          ? start(step, connection)
          : command === 'save'
            ? save(step, id, connection)
            : handIn(step, id, connection);
      await raceErasure(
        database,
        'before',
        step.expertId,
        async (connection) => {
          await expect(run(connection)).rejects.toMatchObject({ reason: 'not_found' });
        },
        { writerLock: userForNoKeyUpdate },
      );
      expect(await completions(step.stepId)).toEqual([]);
    },
  );

  it.each(['start', 'save', 'submit'] as const)(
    'orders %s before erasure and clears its saved answers',
    async (command) => {
      const step = await withPracticeStep();
      const existingId = command === 'start' ? null : await begin(step);
      if (command === 'submit' && existingId !== null) await save(step, existingId);
      const { result: id } = await raceErasure(
        database,
        'after',
        step.expertId,
        async (connection) => {
          if (existingId === null) {
            const page = await start(step, connection);
            if (page.attempt === null) throw new Error('Missing practice attempt');
            return page.attempt.id;
          }
          if (command === 'save') await save(step, existingId, connection);
          else await handIn(step, existingId, connection);
          return existingId;
        },
        { writerLock: userForNoKeyUpdate },
      );
      const [row] = await db.select().from(assessmentAttempts).where(eq(assessmentAttempts.id, id));
      expect(row?.responses).toEqual({});
      await deliver('pipeline.reconcile_attempt', { attemptId: id });
      expect(await completions(step.stepId)).toEqual([]);
    },
  );

  it('waits on the application lock and refuses a Start racing withdrawal', async () => {
    const step = await withPracticeStep();
    const [, result] = await lockRace(database, {
      first: (connection) =>
        connection.transaction(async (tx) => {
          await tx
            .update(applications)
            .set({ status: 'withdrawn', withdrawnAt: new Date() })
            .where(eq(applications.id, step.applicationId));
        }),
      second: (connection) => start(step, connection),
      waitsOn: applicationForNoKeyUpdate,
    });
    expect(result).toMatchObject({
      status: { status: 'blocked', reason: 'application_closed' },
      attempt: null,
    });
  });

  it('waits on the step lock and refuses Start when the step was waived', async () => {
    const step = await withPracticeStep();
    const [, result] = await lockRace(database, {
      first: (connection) =>
        connection.transaction(async (tx) => {
          await tx
            .update(applicationSteps)
            .set({ status: 'waived' })
            .where(eq(applicationSteps.id, step.stepId));
        }),
      second: (connection) => start(step, connection),
      waitsOn: stepForNoKeyUpdate,
    });
    expect(result).toMatchObject({
      status: { status: 'blocked', reason: 'step_done' },
      attempt: null,
    });
  });

  it('samples cutoff after the expert lock and hands in only previously saved answers', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    await save(step, id);
    const [, outcome] = await lockRace(database, {
      first: (connection) =>
        connection.transaction(async (tx) => {
          await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, step.expertId))
            .for('no key update');
          await tx
            .update(assessmentAttempts)
            .set({ dueAt: sql`clock_timestamp() - interval '5 seconds'` })
            .where(eq(assessmentAttempts.id, id));
        }),
      second: (connection) =>
        updatePractice(practiceDeps(connection), step.expertId, id, {
          kind: 'save',
          revision: 1,
          answers: { q1: 0 },
        }),
      waitsOn: userForNoKeyUpdate,
    });
    expect(outcome.attempt).toMatchObject({
      state: 'passed',
      endReason: 'time_limit',
      answers: { q1: 1 },
    });
    await deliver('pipeline.reconcile_attempt', { attemptId: id });
    const audit = await db.select().from(events).where(eq(events.expertId, step.expertId));
    const submissions = audit.filter((event) => event.type === 'assessment_attempt.submitted');
    expect(submissions).toHaveLength(1);
    expect(audit.filter((event) => event.type === 'step.submitted')).toHaveLength(0);
    for (const event of audit) {
      await deliver('notification.dispatch', { eventId: event.id });
      await deliver('notification.dispatch', { eventId: event.id });
    }
    const notices = await db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientUserId, step.expertId));
    expect(notices).toMatchObject([{ eventId: submissions[0]?.id, channel: 'in_app' }]);
    expect(await completions(step.stepId)).toMatchObject([
      { payload: { endReason: 'time_limit', attemptId: id } },
    ]);
  });

  it('the cutoff job ends an empty attempt without a grade or step result', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    await db
      .update(assessmentAttempts)
      .set({ dueAt: sql`clock_timestamp() - interval '10 seconds'` })
      .where(eq(assessmentAttempts.id, id));
    await deliver('pipeline.reconcile_attempt', { attemptId: id });
    const page = await getPracticePage(practiceDeps(db), step.expertId, step.input);
    expect(page.attempt).toMatchObject({ state: 'ended', endReason: 'time_limit' });
    expect(await completions(step.stepId)).toEqual([]);
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'available', completedAt: null });
  });

  it('waits for a concurrent void before a cutoff job reads the attempt again', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    await save(step, id);
    await db
      .update(assessmentAttempts)
      .set({ dueAt: sql`clock_timestamp() - interval '10 seconds'` })
      .where(eq(assessmentAttempts.id, id));
    const [voided] = await lockRace(database, {
      first: (connection) => connection.transaction((tx) => voidAndQueueAttempt(tx, id)),
      pauseAfter: userForUpdate,
      userId: step.expertId,
      second: async (connection) => {
        const handle = buildJobHandlers({ ...target.deps, db: connection })[
          'pipeline.reconcile_attempt'
        ];
        if (handle === undefined) throw new Error('Missing reconcile handler');
        await handle({ attemptId: id }, { jobId: newId(), messageId: newId(), attempt: 1 });
      },
      waitsOn: userForNoKeyUpdate,
    });
    expect(voided).toBe('voided');
    const [attempt] = await db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, id));
    expect(attempt).toMatchObject({ status: 'voided', gradedAt: null, passed: null });
    expect(await completions(step.stepId)).toEqual([]);
  });

  it('refuses locked steps and filters out another expert’s attempt', async () => {
    const step = await withPracticeStep('locked');
    expect(await start(step)).toMatchObject({
      status: { status: 'blocked', reason: 'step_locked' },
      attempt: null,
    });
    const other = await insertUser(db, 'expert');
    expect(await getPracticePage(practiceDeps(db), other.id, step.input)).toMatchObject({
      status: { status: 'blocked', reason: 'not_found' },
      attempt: null,
    });
  });

  it('keeps a paused expert’s existing sitting available but refuses a fresh Start', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    await db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, step.expertId));
    expect(await start(step)).toMatchObject({ status: { status: 'resume', attemptId: id } });
    await save(step, id);
    expect((await handIn(step, id)).attempt.state).toBe('passed');
    expect(await start(step)).toMatchObject({
      status: { status: 'blocked', reason: 'account_blocked' },
    });
  });

  it('does not take a project attempt with an unverified consent generation', async () => {
    const step = await withPracticeStep();
    const projectTarget = {
      kind: 'project_requirement' as const,
      projectId: newId(),
      assessmentId: step.assessmentId,
      consent: { kind: 'offer' as const, id: newId() },
    };
    const unavailable = {
      status: { status: 'blocked', reason: 'consent_required' },
      attempt: null,
    };
    expect(await getPracticePage(practiceDeps(db), step.expertId, projectTarget)).toMatchObject(
      unavailable,
    );
    expect(await startPractice(practiceDeps(db), step.expertId, projectTarget)).toMatchObject(
      unavailable,
    );
    expect(
      await db
        .select()
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.expertId, step.expertId)),
    ).toEqual([]);
  });

  it('uses an expired exact-source pass to distinguish exhausted quota from a current pass', async () => {
    const step = await withPracticeStep();
    const now = new Date();
    const prior = new Date(now.getTime() - 2 * 86_400_000);
    const firstId = newId();
    const lastId = newId();
    await db.insert(assessmentAttempts).values([
      {
        id: firstId,
        expertId: step.expertId,
        assessmentId: step.assessmentId,
        assessmentVersionId: step.versionId,
        applicationStepId: step.stepId,
        applicationId: step.applicationId,
        attemptNumber: 1,
        status: 'graded',
        startedAt: prior,
        submittedAt: prior,
        gradedAt: prior,
        passed: false,
        finalScore: 0,
      },
      {
        id: lastId,
        expertId: step.expertId,
        assessmentId: step.assessmentId,
        assessmentVersionId: step.versionId,
        applicationStepId: step.stepId,
        applicationId: step.applicationId,
        attemptNumber: 2,
        status: 'graded',
        startedAt: prior,
        submittedAt: prior,
        gradedAt: prior,
        passed: true,
        finalScore: 100,
      },
    ]);
    await db
      .update(applicationSteps)
      .set({
        status: 'passed',
        resultAttemptId: lastId,
        score: 100,
        completedAt: prior,
      })
      .where(eq(applicationSteps.id, step.stepId));
    expect(await getPracticePage(practiceDeps(db), step.expertId, step.input)).toMatchObject({
      status: { status: 'ops_required', reason: 'no_attempts_left' },
      remaining: 0,
    });
    await deliver('pipeline.reconcile_attempt', { attemptId: firstId });
    expect(await stepRow(step.stepId)).toMatchObject({ status: 'available', score: null });
    const result = await target.deps.seams.attemptOpsActions.grant(db, {
      expertId: step.expertId,
      actorId: ops.id,
      target: step.input,
      requestId: newId(),
      reason: 'Approved extra practice sitting',
    });
    expect(result).toMatchObject({ status: 'granted', remaining: 1 });
    expect(await getPracticePage(practiceDeps(db), step.expertId, step.input)).toMatchObject({
      status: { status: 'ready', remaining: 1 },
    });
  });

  it('reconciles a saved wait for the system and then ops without duplicating events', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    const submittedAt = new Date();
    await db
      .update(assessmentAttempts)
      .set({
        status: 'submitted',
        awaiting: 'system',
        submittedAt,
        endedAt: submittedAt,
        endReason: 'handed_in',
      })
      .where(eq(assessmentAttempts.id, id));
    await deliver('pipeline.reconcile_attempt', { attemptId: id });
    const submitted = await stepRow(step.stepId);
    expect(submitted).toMatchObject({ status: 'in_progress', submittedAt, score: null });
    await db
      .update(assessmentAttempts)
      .set({ awaiting: 'ops', failureCode: 'marking_failed' })
      .where(eq(assessmentAttempts.id, id));
    for (let replay = 0; replay < 2; replay++)
      await deliver('pipeline.reconcile_attempt', { attemptId: id });
    expect(await stepRow(step.stepId)).toEqual(submitted);
    const activity = await db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, step.stepId), eq(events.type, 'step.submitted')));
    expect(activity.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ attemptId: id, awaiting: 'system' }),
        expect.objectContaining({ attemptId: id, awaiting: 'ops' }),
      ]),
    );
    expect(activity).toHaveLength(2);
    expect(await completions(step.stepId)).toEqual([]);
  });

  it('serializes save and hand-in before a void, then removes the invalid result', async () => {
    const step = await withPracticeStep();
    const id = await begin(step);
    const [, saved] = await lockRace(database, {
      first: (connection) => save(step, id, connection),
      pauseAfter: userForNoKeyUpdate,
      userId: step.expertId,
      second: (connection) => handIn(step, id, connection),
      waitsOn: userForNoKeyUpdate,
    });
    expect(saved.attempt.state).toBe('passed');
    await deliver('pipeline.reconcile_attempt', { attemptId: id });
    const [voided, later] = await lockRace(database, {
      first: (connection) => connection.transaction((tx) => voidAndQueueAttempt(tx, id)),
      pauseAfter: userForUpdate,
      userId: step.expertId,
      second: (connection) => handIn(step, id, connection),
      waitsOn: userForNoKeyUpdate,
    });
    expect(voided).toBe('voided');
    expect(later.attempt.state).toBe('voided');
    await deliver('pipeline.reconcile_attempt', { attemptId: id });
    expect(await stepRow(step.stepId)).toMatchObject({
      status: 'available',
      resultAttemptId: null,
    });
    expect(
      await db
        .select()
        .from(expertStepResults)
        .where(eq(expertStepResults.expertId, step.expertId)),
    ).toEqual([]);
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
      const applied = await db.select().from(processedJobs).where(eq(processedJobs.jobId, jobId));
      expect(applied.map(({ effect }) => effect)).toEqual(['@delivery']);
      const parsed = await db
        .select()
        .from(events)
        .where(and(eq(events.expertId, expert.id), eq(events.type, 'profile.parsed')));
      expect(parsed).toHaveLength(0);
    } finally {
      stop.abort();
      await client.send(new DeleteQueueCommand({ QueueUrl }));
    }
  });
});

it('reconciles a saved hand-in through the real worker process and ElasticMQ', async () => {
  const step = await withPracticeStep();
  const attemptId = await begin(step);
  await save(step, attemptId);
  await handIn(step, attemptId);
  expect(await stepRow(step.stepId)).toMatchObject({ status: 'available', resultAttemptId: null });

  const env = target.deps.env;
  const sqs = new SQSClient({
    region: 'us-east-1',
    endpoint: env.SQS_ENDPOINT,
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const { QueueUrl } = await sqs.send(
    new CreateQueueCommand({
      QueueName: `aptura-practice-worker-${newId()}`,
    }),
  );
  if (QueueUrl === undefined) throw new Error('Missing practice queue');
  const worker = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: fileURLToPath(new URL('../../../worker', import.meta.url)),
    env: {
      ...Object.fromEntries(
        Object.entries(env).flatMap(([key, value]) =>
          value == null ? [] : [[key, String(value)]],
        ),
      ),
      PATH: dirname(process.execPath),
      DATABASE_URL: database.url,
      SQS_QUEUE_URL: QueueUrl,
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  const exit = new Promise<number | null>((resolve) => {
    worker.once('error', () => resolve(-1));
    worker.once('close', resolve);
  });
  try {
    await vi.waitFor(
      async () => {
        expect(worker.exitCode).toBeNull();
        expect(await stepRow(step.stepId)).toMatchObject({
          status: 'passed',
          resultAttemptId: attemptId,
        });
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(await completions(step.stepId)).toHaveLength(1);
  } finally {
    worker.kill('SIGTERM');
    const watchdog = setTimeout(() => worker.kill('SIGKILL'), 6_000);
    try {
      expect(await exit).toBe(0);
    } finally {
      clearTimeout(watchdog);
      await sqs.send(new DeleteQueueCommand({ QueueUrl }));
      sqs.destroy();
    }
  }
});

it('enforces database prerequisites even when the target step is marked available', async () => {
  const step = await withPracticeStep();
  const saved = await stepRow(step.stepId);
  if (!saved) throw new Error('Missing practice step');
  await db.update(jobSteps).set({ position: 2 }).where(eq(jobSteps.id, saved.jobStepId));
  const requirementId = newId();
  const prerequisiteId = newId();
  await db
    .insert(jobSteps)
    .values({ id: requirementId, jobId: saved.jobId, position: 1, kind: 'details' });
  await db.insert(applicationSteps).values({
    id: prerequisiteId,
    applicationId: step.applicationId,
    jobId: saved.jobId,
    jobStepId: requirementId,
    status: 'available',
  });
  expect(await start(step)).toMatchObject({
    status: { status: 'blocked', reason: 'step_locked' },
    attempt: null,
  });
  await db
    .update(applicationSteps)
    .set({ status: 'waived' })
    .where(eq(applicationSteps.id, prerequisiteId));
  expect(await start(step)).toMatchObject({ attempt: { id: expect.any(String) } });
});

it('ends an inaccessible sitting and starts the replacement atomically', async () => {
  const prior = await withPracticeStep();
  const replacement = await withPracticeStep('available', {
    id: prior.expertId,
    email: prior.email,
  });
  const priorId = await begin(prior);
  await db
    .update(applications)
    .set({ status: 'withdrawn', withdrawnAt: new Date() })
    .where(eq(applications.id, prior.applicationId));
  const attempts = () =>
    db.select().from(assessmentAttempts).where(eq(assessmentAttempts.expertId, prior.expertId));
  const queued = () =>
    db
      .select()
      .from(outboxMessages)
      .where(sql`${outboxMessages.payload}->>'attemptId' = ${priorId}`);
  const before = await queued();
  const broken = {
    ...practiceDeps(db),
    seams: {
      ...target.deps.seams,
      attemptProgress: {
        ...target.deps.seams.attemptProgress,
        getStartStatus: vi
          .fn(target.deps.seams.attemptProgress.getStartStatus)
          .mockImplementationOnce(target.deps.seams.attemptProgress.getStartStatus)
          .mockRejectedValueOnce(new Error('rollback final response')),
      },
    },
  };
  await expect(startPractice(broken, prior.expertId, replacement.input)).rejects.toThrow(
    'rollback final response',
  );
  expect(await attempts()).toMatchObject([{ id: priorId, status: 'in_progress', endedAt: null }]);
  expect(await queued()).toEqual(before);

  const newId = await begin(replacement);
  expect(await attempts()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: priorId,
        status: 'expired',
        endReason: 'access_ended',
        endedAt: expect.any(Date),
      }),
      expect.objectContaining({
        id: newId,
        status: 'in_progress',
        applicationStepId: replacement.stepId,
      }),
    ]),
  );
  expect(await attempts()).toHaveLength(2);
  expect(await queued()).toHaveLength(before.length + 1);
});
