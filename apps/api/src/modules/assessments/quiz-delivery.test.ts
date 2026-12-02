import { request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import {
  acquireRecoveryLease,
  applications,
  applicationSteps,
  assessmentAdjustments,
  assessmentAttemptDelivery,
  assessmentAttemptGrants,
  assessmentAttempts,
  assessmentDecisions,
  assessmentRecoveryProgress,
  assessments,
  assessmentStartReceipts,
  assessmentVersions,
  createDb,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  expertStepResults,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  newId,
  outboxMessages,
  rateLimits,
  releaseRecoveryLease,
  users,
  voidAssessmentAttempt,
  type AssessmentKind,
  type Db,
  type StepKind,
  type Tx,
} from '@aptura/db';
import type * as Database from '@aptura/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssessmentAccess } from '../../contracts/attempts.js';
import { createLogger } from '../../core/logger.js';
import {
  attachRecoveryFence,
  detachRecoveryFence,
  recoveryFence,
} from '../../core/recovery/fence.js';
import { buildJobHandlers } from '../../job-handlers.js';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  withTestReplica,
  type TestApp,
} from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import { getAttempt, saveAnswers, submitAttempt } from './answers.js';
import type {
  AnswerChanges,
  AttemptView,
  MyAssessments,
  ResultView,
  SaveResult,
  StartResult,
  StartView,
  SubmitResult,
} from './api-types.js';
import type * as Marking from './marking.js';
import { recoverAttempts } from './recovery.js';
import { startAttempt } from './start.js';

/** Null uses the real database clock and the real marking. */
const control = vi.hoisted(() => ({
  now: null as Date | null,
  markingFails: false,
}));
vi.mock('@aptura/db', async (load) => {
  const actual = await load<typeof Database>();
  return {
    ...actual,
    assessmentClock: async (tx: Parameters<typeof actual.assessmentClock>[0]) =>
      control.now ?? actual.assessmentClock(tx),
  };
});
vi.mock('./marking.js', async (load) => {
  const actual = await load<typeof Marking>();
  return {
    ...actual,
    markQuiz: (...args: Parameters<typeof actual.markQuiz>) => {
      if (control.markingFails) throw new Error('private-marking-detail');
      return actual.markQuiz(...args);
    },
  };
});

const database = useTestDatabase();
let target: TestApp;

beforeEach(async () => {
  control.now = null;
  control.markingFails = false;
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
const applicationForNoKeyUpdate = /select .* from "applications" .* for no key update$/i;
const stepForNoKeyUpdate = /select .* from "application_steps" .* for no key update$/i;
const attemptForNoKeyUpdate = /select .* from "assessment_attempts" .* for no key update$/i;

function only<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined || rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`);
  return row;
}

const choose = (...optionIds: string[]) => ({ type: 'choices' as const, optionIds });
const RIGHT: AnswerChanges = { first: choose('b'), second: choose('a', 'c') };
const WRONG: AnswerChanges = { first: choose('a'), second: choose('b') };

const content = {
  schemaVersion: 1,
  kind: 'quiz',
  instructions: 'Choose the best answers.',
  items: [
    {
      id: 'first',
      type: 'single',
      prompt: 'Which one?',
      points: 1,
      options: ['a', 'b', 'c'].map((id) => ({ id, text: `Choice ${id}` })),
      correctOptionIds: ['b'],
    },
    {
      id: 'second',
      type: 'multiple',
      prompt: 'Which two?',
      points: 1,
      options: ['a', 'b', 'c'].map((id) => ({ id, text: `Choice ${id}` })),
      correctOptionIds: ['a', 'c'],
    },
  ],
};

type Account = Awaited<ReturnType<typeof insertAccount>>;

async function signIn(account: Account, site: 'expert' | 'ops' = 'expert') {
  const browser = new TestBrowser(target);
  expect((await browser.signIn(site, account.email)).error).toBeUndefined();
  return browser;
}

/** One application with one test step. Every row goes through the real guards. */
async function makeStep(
  options: {
    expert?: Account;
    assessmentKind?: AssessmentKind;
    stepKind?: Extract<StepKind, 'assessment' | 'project_test'>;
    state?: 'locked' | 'available';
    rules?: Partial<typeof assessmentVersions.$inferInsert>;
    /** Use the same quiz as another application. */
    quiz?: { assessmentId: string; versionId: string };
  } = {},
) {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const expert = options.expert ?? (await insertAccount(db, 'expert'));
  const [jobId, jobStepId, applicationId, stepId] = [newId(), newId(), newId(), newId()];
  const assessmentId = options.quiz?.assessmentId ?? newId();
  const versionId = options.quiz?.versionId ?? newId();
  const kind = options.stepKind ?? 'assessment';
  if (options.quiz === undefined) {
    await db.insert(assessments).values({
      id: assessmentId,
      kind: options.assessmentKind ?? 'quiz',
      title: 'Evidence basics',
      status: 'active',
      createdBy: ops.id,
    });
    await db.insert(assessmentVersions).values({
      id: versionId,
      assessmentId,
      version: 1,
      content,
      passScore: 60,
      maxAttempts: 2,
      retakeCooldownHours: 0,
      timeLimitSeconds: 900,
      resultValidDays: 365,
      publishedAt: new Date(),
      createdBy: ops.id,
      ...options.rules,
    });
  }
  await db
    .insert(jobs)
    .values({ id: jobId, title: 'Evidence reviewer', description: 'Review.', createdBy: ops.id });
  await db.insert(jobSteps).values({ id: jobStepId, jobId, position: 1, kind, assessmentId });
  await db.insert(applications).values({
    id: applicationId,
    expertId: expert.id,
    jobId,
    status: kind === 'project_test' ? 'onboarding' : 'in_assessment',
    submittedAt: new Date(),
  });
  await db.insert(applicationSteps).values({
    id: stepId,
    applicationId,
    jobId,
    jobStepId,
    status: options.state ?? 'available',
  });
  return { ops, expert, assessmentId, versionId, jobId, applicationId, stepId };
}

/** The expert's calls, exactly as the pages make them. */
function quiz(browser: TestBrowser, stepId = '') {
  const call = <T>(path: string, input: object) =>
    browser.mutate<T>('expert', `assessments.delivery.${path}`, input);
  const step = { kind: 'application_step' as const, applicationStepId: stepId };
  return {
    getStart: () => call<StartView>('getStart', { target: step }),
    start: (requestId = newId()) => call<StartResult>('start', { target: step, requestId }),
    get: (attemptId: string) => call<AttemptView>('getAttempt', { attemptId }),
    save: (attemptId: string, baseRevision: number, changes: AnswerChanges, saveId = newId()) =>
      call<SaveResult>('saveAnswers', { attemptId, saveId, baseRevision, changes }),
    submit: (attemptId: string, revision: number) =>
      call<SubmitResult>('submit', { attemptId, revision }),
    result: (attemptId: string) => call<ResultView>('getResult', { attemptId }),
  };
}

async function begin(step: Awaited<ReturnType<typeof makeStep>>) {
  const api = quiz(await signIn(step.expert), step.stepId);
  const started = await api.start();
  const attemptId = started.data?.attemptId;
  if (attemptId == null) throw new Error(`Start failed: ${started.raw}`);
  return { api, attemptId };
}

const readAttempt = async (id: string) =>
  only(await database.db.select().from(assessmentAttempts).where(eq(assessmentAttempts.id, id)));
const readStep = async (id: string) =>
  only(await database.db.select().from(applicationSteps).where(eq(applicationSteps.id, id)));
const readDecisions = (attemptId: string) =>
  database.db
    .select()
    .from(assessmentDecisions)
    .where(eq(assessmentDecisions.attemptId, attemptId));
const readEvents = async (subjectId: string) =>
  (
    await database.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.subjectId, subjectId))
      .orderBy(asc(events.occurredAt), asc(events.id))
  ).map(({ type }) => type);
const readJobs = (attemptId: string, jobName = 'pipeline.reconcile_attempt') =>
  database.db
    .select()
    .from(outboxMessages)
    .where(
      and(
        eq(outboxMessages.jobName, jobName),
        sql`${outboxMessages.payload}->>'attemptId' = ${attemptId}`,
      ),
    );

/** Runs the real reconcile handler, as the worker does. */
async function reconcile(attemptId: string, db = database.db) {
  const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
  if (handle === undefined) throw new Error('Missing reconcile handler');
  await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

describe('the whole quiz', () => {
  it('starts, saves, reloads, changes, hands in once, marks once and updates the step', async () => {
    const step = await makeStep();
    const browser = await signIn(step.expert);
    const api = quiz(browser, step.stepId);

    const before = await api.getStart();
    expect(before.error).toBeUndefined();
    expect(before.data).toMatchObject({
      state: { status: 'ready' },
      assessment: { itemCount: 2, attemptsLeft: 2, timeLimitWithExtraSeconds: 900 },
      latestAttemptId: null,
      applicationId: step.applicationId,
    });

    const requestId = newId();
    const started = await api.start(requestId);
    const attemptId = started.data?.attemptId ?? '';
    expect(attemptId).not.toBe('');
    expect((await api.start(requestId)).data?.attemptId).toBe(attemptId);
    const opened = (await api.get(attemptId)).data;
    expect(opened).toMatchObject({ progress: { state: 'open', revision: 0, answers: {} } });

    expect((await api.save(attemptId, 0, { first: choose('a') })).data).toMatchObject({
      outcome: 'saved',
      attempt: { revision: 1 },
    });
    // A reload in a new tab shows the same answers and the same deadline.
    const reloaded = (await quiz(await signIn(step.expert)).get(attemptId)).data;
    expect(reloaded?.progress).toMatchObject({
      revision: 1,
      answers: { first: choose('a') },
      dueAt: opened?.progress.dueAt,
      cutoffAt: opened?.progress.cutoffAt,
    });
    expect((await api.save(attemptId, 1, RIGHT)).data?.attempt).toMatchObject({
      revision: 2,
      answers: RIGHT,
    });

    expect((await api.submit(attemptId, 1)).data).toMatchObject({
      outcome: 'stale',
      attempt: { state: 'open', revision: 2 },
    });
    const submitted = (await api.submit(attemptId, 2)).data;
    expect(submitted).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 2 },
    });
    expect((await api.submit(attemptId, 2)).data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', revision: 2 },
    });

    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'graded',
      finalScore: 100,
      passed: true,
    });
    expect(only(await readDecisions(attemptId))).toMatchObject({
      revision: 1,
      source: 'answer_key',
      score: 100,
      passed: true,
      decidedBy: null,
    });
    expect(await readEvents(attemptId)).toEqual([
      'assessment_attempt.started',
      'assessment_attempt.submitted',
      'assessment_attempt.graded',
    ]);
    // Start, the check at the cutoff, and one for handing in and marking.
    expect(await readJobs(attemptId)).toHaveLength(3);

    // Only the real job may change the step or the shared result.
    expect(await readStep(step.stepId)).toMatchObject({ status: 'available', score: null });
    expect((await api.result(attemptId)).data).toMatchObject({
      passed: true,
      application: { id: step.applicationId, state: 'updating' },
      next: 'system',
      startPath: null,
    });
    await reconcile(attemptId);
    await reconcile(attemptId);
    expect(await readStep(step.stepId)).toMatchObject({
      status: 'passed',
      resultAttemptId: attemptId,
    });
    expect((await readEvents(step.stepId)).filter((type) => type === 'step.completed')).toEqual([
      'step.completed',
    ]);
    expect((await api.result(attemptId)).data).toMatchObject({
      passed: true,
      application: { state: 'current' },
    });
    expect((await api.getStart()).data?.state).toEqual({
      status: 'blocked',
      reason: 'already_passed',
    });
  });

  it('allows the second try after a normal fail, and the pass then counts', async () => {
    const step = await makeStep();
    const { api, attemptId: failed } = await begin(step);
    await api.save(failed, 0, WRONG);
    expect((await api.submit(failed, 1)).data?.attempt.state).toBe('not_passed');
    await reconcile(failed);
    expect(await readStep(step.stepId)).toMatchObject({
      status: 'failed',
      resultAttemptId: failed,
    });
    expect((await api.result(failed)).data).toMatchObject({
      passed: false,
      next: 'expert',
      startPath: `/assessments/start/step/${step.stepId}`,
      retryAt: null,
    });

    const passed = (await api.start()).data?.attemptId ?? '';
    expect(passed).not.toBe(failed);
    await api.save(passed, 0, RIGHT);
    expect((await api.submit(passed, 1)).data?.attempt.state).toBe('passed');
    // A late job for the old attempt must not bring the fail back.
    await reconcile(passed);
    await reconcile(failed);
    expect(await readStep(step.stepId)).toMatchObject({
      status: 'passed',
      resultAttemptId: passed,
    });
    expect(
      only(
        await database.db
          .select()
          .from(expertStepResults)
          .where(eq(expertStepResults.expertId, step.expert.id)),
      ),
    ).toMatchObject({ status: 'passed', sourceAttemptId: passed });
  });

  it('keeps one attempt for 20 Starts together, whether or not they share a request ID', async () => {
    for (const shared of [true, false]) {
      const step = await makeStep();
      const api = quiz(await signIn(step.expert), step.stepId);
      const requestId = newId();
      const replies = await Promise.all(
        Array.from({ length: 20 }, () => api.start(shared ? requestId : newId())),
      );
      expect(replies.map(({ error }) => error)).toEqual(Array(20).fill(undefined));
      const attempt = only(
        await database.db
          .select()
          .from(assessmentAttempts)
          .where(eq(assessmentAttempts.expertId, step.expert.id)),
      );
      expect(new Set(replies.map(({ data }) => data?.attemptId))).toEqual(new Set([attempt.id]));
      expect(
        await database.db
          .select()
          .from(assessmentStartReceipts)
          .where(eq(assessmentStartReceipts.attemptId, attempt.id)),
      ).toHaveLength(shared ? 1 : 20);
      expect(
        only(
          await database.db
            .select()
            .from(assessmentAttemptDelivery)
            .where(eq(assessmentAttemptDelivery.attemptId, attempt.id)),
        ),
      ).toMatchObject({ originalTimeLimitSeconds: 900 });
      expect(await readEvents(attempt.id)).toEqual(['assessment_attempt.started']);
    }
  });

  it('lets a newer fail replace an older, expired pass, even if an old job runs late', async () => {
    const step = await makeStep({ rules: { resultValidDays: 1 } });
    const at = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const oldPass = newId();
    await database.db.insert(assessmentAttempts).values({
      ...attemptValues(step, oldPass),
      status: 'graded',
      startedAt: at,
      submittedAt: at,
      gradedAt: at,
      finalScore: 100,
      passed: true,
    });
    await reconcile(oldPass);
    const { api, attemptId } = await begin(step);
    await api.save(attemptId, 0, WRONG);
    await api.submit(attemptId, 1);
    await reconcile(attemptId);
    await reconcile(oldPass);
    expect(await readStep(step.stepId)).toMatchObject({
      status: 'failed',
      resultAttemptId: attemptId,
    });
    expect(
      (await readResults(step.expert.id)).map((row) => [row.status, row.sourceAttemptId]),
    ).toEqual([['failed', attemptId]]);
  });
});

/** An attempt for this step, as if it was saved by something else. */
function attemptValues(step: Awaited<ReturnType<typeof makeStep>>, id = newId()) {
  return {
    id,
    expertId: step.expert.id,
    assessmentId: step.assessmentId,
    assessmentVersionId: step.versionId,
    applicationStepId: step.stepId,
    applicationId: step.applicationId,
    attemptNumber: 1,
  };
}

const readResults = (expertId: string) =>
  database.db.select().from(expertStepResults).where(eq(expertStepResults.expertId, expertId));

/** Every row a refused call could change, for everyone. */
async function readEverything(db: Pick<Db, 'select'> = database.db) {
  return {
    attempts: await db.select().from(assessmentAttempts).orderBy(assessmentAttempts.id),
    delivery: await db
      .select()
      .from(assessmentAttemptDelivery)
      .orderBy(assessmentAttemptDelivery.attemptId),
    receipts: await db.select().from(assessmentStartReceipts).orderBy(assessmentStartReceipts.id),
    decisions: await db.select().from(assessmentDecisions).orderBy(assessmentDecisions.id),
    adjustments: await db.select().from(assessmentAdjustments).orderBy(assessmentAdjustments.id),
    grants: await db.select().from(assessmentAttemptGrants).orderBy(assessmentAttemptGrants.id),
    steps: await db.select().from(applicationSteps).orderBy(applicationSteps.id),
    results: await db.select().from(expertStepResults).orderBy(expertStepResults.id),
    limits: await db.select().from(rateLimits).orderBy(rateLimits.keyHash),
    events: await db.select().from(events).orderBy(events.id),
    jobs: await db.select().from(outboxMessages).orderBy(outboxMessages.id),
  };
}

/** Runs something that must be refused, and checks that it changed nothing. */
async function changesNothing<T>(run: () => Promise<T>): Promise<T> {
  const before = await readEverything();
  const result = await run();
  expect(await readEverything()).toEqual(before);
  return result;
}

const setDue = (attemptId: string, due: ReturnType<typeof sql>) =>
  database.db
    .update(assessmentAttempts)
    .set({ dueAt: due })
    .where(eq(assessmentAttempts.id, attemptId));
const makeOverdue = (attemptId: string) =>
  setDue(attemptId, sql`clock_timestamp() - interval '1 minute'`);

const withdraw = (db: Pick<Db, 'update'>, applicationId: string) =>
  db
    .update(applications)
    .set({ status: 'withdrawn', withdrawnAt: new Date() })
    .where(eq(applications.id, applicationId));
const setStepStatus = (
  db: Pick<Db, 'update'>,
  stepId: string,
  status: 'locked' | 'waived' | 'available',
) => db.update(applicationSteps).set({ status }).where(eq(applicationSteps.id, stepId));

/** One recovery pass with a real lease, as the worker runs it. */
async function recover(options: { db?: Db; access?: AssessmentAccess; limit?: number } = {}) {
  const db = options.db ?? database.db;
  const lease = await acquireRecoveryLease(db, 'assessments.recover_attempts', 60_000);
  if (lease === null) throw new Error('Another pass holds the lease');
  const { signal } = new AbortController();
  attachRecoveryFence(signal, recoveryFence(db, lease, signal));
  try {
    const access = options.access ?? target.deps.seams.assessmentAccess;
    await recoverAttempts(access)({ db, limit: options.limit ?? 100, signal });
  } finally {
    detachRecoveryFence(signal);
    await releaseRecoveryLease(db, lease);
  }
}

/**
 * Recovery handles every attempt in the database. Before a test checks that a
 * pass changes nothing, make each attempt left by earlier tests due now and
 * recover it, so none can fall due during the check. The second pass starts
 * from the beginning if the first one finished a saved position.
 */
async function recoverEverything() {
  const old = sql`clock_timestamp() - interval '2 minutes'`;
  await database.db
    .update(assessmentAttempts)
    .set({ dueAt: sql`least(${assessmentAttempts.dueAt}, ${old})` })
    .where(eq(assessmentAttempts.status, 'in_progress'));
  await database.db
    .update(assessmentAttempts)
    .set({ endedAt: sql`least(${assessmentAttempts.endedAt}, ${old})` })
    .where(
      and(eq(assessmentAttempts.status, 'submitted'), eq(assessmentAttempts.awaiting, 'system')),
    );
  await recover({ limit: 10_000 });
  await recover({ limit: 10_000 });
}

const mark = async (
  attemptId: string,
  tryNumber: number,
  options: { generation?: number; db?: Db } = {},
) => {
  const db = options.db ?? database.db;
  const handle = buildJobHandlers(createTestApp(db).deps)['assessment.mark_attempt'];
  if (handle === undefined) throw new Error('Missing marking handler');
  const job = { attemptId, generation: options.generation ?? 0, tryNumber };
  await handle(job, { jobId: newId(), messageId: newId(), attempt: 1 });
};

describe('starting', () => {
  it('returns the saved attempt for a repeated request, even after it was marked', async () => {
    const step = await makeStep();
    const other = await makeStep({ expert: step.expert });
    const browser = await signIn(step.expert);
    const api = quiz(browser, step.stepId);
    const requestId = newId();
    const attemptId = (await api.start(requestId)).data?.attemptId ?? '';
    await api.save(attemptId, 0, WRONG);
    await api.submit(attemptId, 1);

    const again = await changesNothing(() => api.start(requestId));
    expect(again.data?.attemptId).toBe(attemptId);
    const changed = await changesNothing(() => quiz(browser, other.stepId).start(requestId));
    expect(changed.error?.data.reason).toBe('request_id_reused');
  });

  it('keeps the limit on tries and the wait between them', async () => {
    const waiting = await makeStep({ rules: { retakeCooldownHours: 24 } });
    const first = await begin(waiting);
    await first.api.submit(first.attemptId, 0);
    const cooldown = await changesNothing(() => first.api.start());
    expect(cooldown.data).toMatchObject({
      attemptId: null,
      start: { state: { status: 'cooldown', retryAt: expect.any(String) } },
    });
    const state = cooldown.data?.start.state;
    expect((await first.api.result(first.attemptId)).data).toMatchObject({
      next: 'expert',
      retryAt: state?.status === 'cooldown' ? state.retryAt : '',
    });

    const limited = await makeStep();
    const { api, attemptId } = await begin(limited);
    await api.submit(attemptId, 0);
    const last = (await api.start()).data?.attemptId ?? '';
    await api.submit(last, 0);
    expect((await changesNothing(() => api.start())).data).toMatchObject({
      attemptId: null,
      start: {
        state: { status: 'ops_required', reason: 'no_attempts_left', attemptId: last },
        assessment: { attemptsLeft: 0 },
      },
    });
    expect((await api.result(last)).data).toMatchObject({ next: 'ops', startPath: null });
  });

  it('links to another open quiz, and only replaces one for the same quiz that lost access', async () => {
    const first = await makeStep();
    const otherQuiz = await makeStep({ expert: first.expert });
    const sameQuiz = await makeStep({ expert: first.expert, quiz: first });
    const { attemptId } = await begin(first);
    const browser = await signIn(first.expert);
    for (const { stepId } of [otherQuiz, sameQuiz]) {
      const refused = await changesNothing(() => quiz(browser, stepId).start());
      expect(refused.data).toMatchObject({
        attemptId: null,
        start: { state: { status: 'other_attempt_open', attemptId } },
      });
    }

    await withdraw(database.db, first.applicationId);
    // An unreachable attempt for a different quiz is left for the worker.
    const separate = (await quiz(browser, otherQuiz.stepId).start()).data?.attemptId ?? '';
    expect(await readAttempt(attemptId)).toMatchObject({ status: 'in_progress' });
    await quiz(browser).submit(separate, 0);
    const replacement = (await quiz(browser, sameQuiz.stepId).start()).data?.attemptId ?? '';
    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'expired',
      endReason: 'access_ended',
    });
    expect(await readAttempt(replacement)).toMatchObject({
      status: 'in_progress',
      attemptNumber: 2,
      applicationStepId: sameQuiz.stepId,
    });
  });

  it('uses extra time that was already approved, and refuses any request for more', async () => {
    const step = await makeStep();
    await database.db.insert(assessmentAdjustments).values({
      expertId: step.expert.id,
      assessmentId: step.assessmentId,
      status: 'approved',
      percent: 50,
      requestId: newId(),
      decisionRequestId: newId(),
      decisionHash: 'a'.repeat(64),
      decidedBy: step.ops.id,
      decidedAt: new Date(),
    });
    const { api, attemptId } = await begin(step);
    const attempt = await readAttempt(attemptId);
    expect((attempt.dueAt?.getTime() ?? 0) - attempt.startedAt.getTime()).toBe(1_350_000);
    expect((await api.getStart()).data?.assessment).toMatchObject({
      rules: { timeLimitSeconds: 900 },
      timeLimitWithExtraSeconds: 1_350,
      extraTime: { status: 'approved', percent: 50 },
    });
    // The check runs at the extended cutoff, never before it.
    const check = (await readJobs(attemptId)).map(({ availableAt }) => availableAt.getTime());
    expect(Math.max(...check)).toBeGreaterThanOrEqual((attempt.dueAt?.getTime() ?? 0) + 5_000);

    const browser = await signIn(step.expert);
    const ops = await insertAccount(database.db, 'ops');
    const opsBrowser = await signIn(ops, 'ops');
    await changesNothing(async () => {
      const ask = { assessmentId: step.assessmentId, requestId: newId() };
      // Asking once time is approved returns what is saved, and saves nothing.
      expect((await browser.mutate('expert', 'assessments.extraTime.request', ask)).data).toEqual({
        status: 'approved',
        percent: 50,
      });
      const old = await browser.mutate('expert', 'assessments.delivery.requestExtraTime', ask);
      expect(old.error?.data.reason).toBe('not_found');
      const decide = { adjustmentId: newId(), requestId: newId() };
      const decided = await opsBrowser.mutate('ops', 'assessments.extraTime.decide', decide);
      expect(decided.error?.data.reason).toBe('not_found');
      for (const path of ['grant', 'ops.allowAnotherAttempt', 'delivery.grant']) {
        const result = await opsBrowser.mutate('ops', `assessments.${path}`, {});
        expect(result.error?.data.reason).toBe('not_found');
      }
    });
  });

  // Compliance C8: the request is saved with no reason, ops is alerted, and nothing is granted.
  it('records an extra-time request once, and lists it for ops', async () => {
    const step = await makeStep();
    const browser = await signIn(step.expert);
    const ask = { assessmentId: step.assessmentId, requestId: newId() };
    const first = await browser.mutate('expert', 'assessments.extraTime.request', ask);
    expect(first.error).toBeUndefined();
    expect(first.data).toEqual({ status: 'requested', percent: null });
    // The same request again, and a new one while it is open, save nothing more.
    await browser.mutate('expert', 'assessments.extraTime.request', ask);
    await browser.mutate('expert', 'assessments.extraTime.request', {
      ...ask,
      requestId: newId(),
    });
    const rows = await database.db
      .select()
      .from(assessmentAdjustments)
      .where(eq(assessmentAdjustments.expertId, step.expert.id));
    expect(rows).toMatchObject([
      { assessmentId: step.assessmentId, status: 'requested', percent: null, decidedBy: null },
    ]);
    const [saved] = await database.db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(eq(events.subjectId, rows[0]?.id ?? ''));
    expect(saved).toEqual({
      type: 'assessment_adjustment.requested',
      payload: { assessmentId: step.assessmentId },
    });
    // Start shows it, and the time limit is unchanged.
    const api = quiz(browser, step.stepId);
    expect((await api.getStart()).data?.assessment).toMatchObject({
      timeLimitWithExtraSeconds: 900,
      extraTime: { status: 'requested', percent: null },
    });

    const opsBrowser = await signIn(await insertAccount(database.db, 'ops'), 'ops');
    const listed = await opsBrowser.query<{ expertId: string }[]>(
      'ops',
      'assessments.extraTime.requests',
    );
    expect(listed.data).toEqual(
      expect.arrayContaining([expect.objectContaining({ expertId: step.expert.id })]),
    );
    expect((await browser.query('expert', 'assessments.extraTime.requests')).error).toBeDefined();
    // An assessment the expert was never asked to take is not found.
    const stranger = await browser.mutate('expert', 'assessments.extraTime.request', {
      assessmentId: newId(),
      requestId: newId(),
    });
    expect(stranger.error?.data.reason).toBe('not_found');
  });

  it('does not start a version it cannot show', async () => {
    const broken = await makeStep({ rules: { content: { items: [] } } });
    const api = quiz(await signIn(broken.expert), broken.stepId);
    const refused = await changesNothing(() => api.start());
    expect(refused.data).toMatchObject({
      attemptId: null,
      start: { state: { status: 'blocked', reason: 'version_not_available' }, assessment: null },
    });
  });

  it('refuses a Start, and saves nothing, when a version is published after its locks', async () => {
    const step = await makeStep();
    const [outcome] = await lockRace(database, {
      first: (db) =>
        startAttempt({ ...target.deps, db }, step.expert.id, {
          target: { kind: 'application_step', applicationStepId: step.stepId },
          requestId: newId(),
        }).catch((error: unknown) => error),
      pauseAfter: /select .* from "assessment_versions" .* for key share$/i,
      second: (db) =>
        db.insert(assessmentVersions).values({
          assessmentId: step.assessmentId,
          version: 2,
          content,
          passScore: 60,
          publishedAt: new Date(),
          createdBy: step.ops.id,
        }),
      waitsOn: null,
    });
    expect(outcome).toMatchObject({ reason: 'assessment_changed' });
    expect(
      await database.db
        .select()
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.expertId, step.expert.id)),
    ).toEqual([]);
  });
});

describe('saving and handing in', () => {
  it('saves one request once, and refuses its ID with other answers', async () => {
    const { api, attemptId } = await begin(await makeStep());
    const saveId = newId();
    const [a, b] = await Promise.all([
      api.save(attemptId, 0, RIGHT, saveId),
      api.save(attemptId, 0, RIGHT, saveId),
    ]);
    for (const reply of [a, b]) {
      expect(reply.data).toMatchObject({ outcome: 'saved', attempt: { revision: 1 } });
    }
    await changesNothing(async () => {
      // The order of the questions doesn't make it a different request.
      const reordered = { second: RIGHT['second'] ?? null, first: RIGHT['first'] ?? null };
      expect((await api.save(attemptId, 0, reordered, saveId)).data?.outcome).toBe('saved');
      for (const [revision, changes] of [
        [0, WRONG],
        [1, RIGHT],
      ] as const) {
        const reused = await api.save(attemptId, revision, changes, saveId);
        expect(reused.error?.data.reason).toBe('request_id_reused');
      }
    });

    // A later save from another tab means the old request can't replace it.
    expect((await api.save(attemptId, 1, WRONG)).data?.attempt.revision).toBe(2);
    const stale = await changesNothing(() => api.save(attemptId, 0, RIGHT, saveId));
    expect(stale.data).toMatchObject({
      outcome: 'stale',
      attempt: { revision: 2, answers: WRONG },
    });
  });

  it('answers a repeated save after the attempt ended, without changing the result', async () => {
    const { api, attemptId } = await begin(await makeStep());
    const saveId = newId();
    await api.save(attemptId, 0, RIGHT, saveId);
    await api.submit(attemptId, 1);
    await changesNothing(async () => {
      expect((await api.save(attemptId, 0, RIGHT, saveId)).data).toMatchObject({
        outcome: 'saved',
        attempt: { state: 'passed', revision: 1 },
      });
      expect((await api.save(attemptId, 1, WRONG)).data).toMatchObject({
        outcome: 'closed',
        attempt: { state: 'passed', answers: RIGHT },
      });
      // Another tab handing in an older revision is told what counted.
      expect((await api.submit(attemptId, 0)).data).toMatchObject({
        outcome: 'closed',
        attempt: { state: 'passed', revision: 1 },
      });
    });
  });

  it('refuses answers that do not fit the quiz, and changes nothing', async () => {
    const { api, attemptId } = await begin(await makeStep());
    await changesNothing(async () => {
      const refused: AnswerChanges[] = [
        { missing: choose('a') },
        { first: choose('missing') },
        { first: choose('a', 'b') },
        { second: choose('a', 'a') },
        { first: { type: 'text', text: 'a' } },
      ];
      for (const changes of refused) {
        expect((await api.save(attemptId, 0, changes)).error?.data.reason).toBe('invalid_answer');
      }
      const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`q${i}`, null]));
      const long = { first: choose('x'.repeat(65)) };
      for (const changes of [many, long]) {
        expect((await api.save(attemptId, 0, changes)).status).toBe(400);
      }
    });
  });

  it('marks a blank quiz that was handed in on purpose', async () => {
    const { api, attemptId } = await begin(await makeStep());
    expect((await api.submit(attemptId, 0)).data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'not_passed', answers: {} },
    });
    expect(only(await readDecisions(attemptId))).toMatchObject({ score: 0, passed: false });
  });

  it('saves nothing when part of the save fails, and never logs or returns the answers', async () => {
    const { attemptId, step } = await beginWith(await makeStep());
    const lines: string[] = [];
    // The real logger, because it is what keeps error details out.
    const log = createLogger('api', { write: (line: string) => void lines.push(line) });
    target = createTestApp(database.db, { log });
    const api = quiz(await signIn(step.expert));
    const client = database.db.$client;
    const before = await readAttempt(attemptId);
    await client`CREATE FUNCTION public.reject_test_save() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'private-database-detail'; END $$`;
    await client`CREATE TRIGGER reject_test_save BEFORE UPDATE ON assessment_attempt_delivery
      FOR EACH ROW EXECUTE FUNCTION public.reject_test_save()`;
    try {
      const failed = await api.save(attemptId, 0, { second: choose('a', 'c') });
      expect(failed.status).toBe(500);
      expect(failed.raw).not.toMatch(/private-database-detail|optionIds|choices/);
    } finally {
      await client`DROP TRIGGER reject_test_save ON assessment_attempt_delivery`;
      await client`DROP FUNCTION public.reject_test_save()`;
    }
    expect(await readAttempt(attemptId)).toEqual(before);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).not.toMatch(/private-database-detail|optionIds|choices|correct/);
  });
});

async function beginWith(step: Awaited<ReturnType<typeof makeStep>>) {
  return { ...(await begin(step)), step };
}

describe('the cutoff', () => {
  /** A deadline that has passed, so a controlled time never goes beyond the database's own. */
  async function beginAt(micros: 0 | 500) {
    const started = await beginWith(await makeStep());
    await started.api.save(started.attemptId, 0, RIGHT);
    await setDue(
      started.attemptId,
      sql`date_trunc('second', clock_timestamp()) - interval '1 minute' + ${micros} * interval '1 microsecond'`,
    );
    const cutoff = (await readCutoff(started.attemptId)).getTime();
    return { ...started, cutoff };
  }
  async function readCutoff(attemptId: string) {
    const [row] = await database.db
      .select({
        at: sql<string>`ceil(extract(epoch FROM ${assessmentAttempts.dueAt} + interval '5 seconds') * 1000)`,
      })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    return new Date(Number(row?.at));
  }

  it.each([0, 500] as const)(
    'saves just before it, and refuses exactly at and after it (%i microseconds)',
    async (micros) => {
      for (const offset of [-1, 0, 1]) {
        const { api, attemptId, cutoff } = await beginAt(micros);
        control.now = new Date(cutoff + offset);
        const saved = (await api.save(attemptId, 1, WRONG)).data;
        expect(saved).toMatchObject(
          offset < 0
            ? { outcome: 'saved', attempt: { state: 'open', revision: 2, answers: WRONG } }
            : {
                outcome: 'closed',
                attempt: { state: 'passed', endReason: 'time_limit', revision: 1, answers: RIGHT },
              },
        );
        expect(saved?.attempt.cutoffAt).toBe(new Date(cutoff).toISOString());
        control.now = null;
        if (offset < 0) continue;
        const [exact] = await database.db
          .select({
            same: sql<boolean>`${assessmentAttempts.submittedAt} = ${assessmentAttempts.dueAt} + interval '5 seconds'
              AND ${assessmentAttempts.endedAt} = ${assessmentAttempts.submittedAt}`,
          })
          .from(assessmentAttempts)
          .where(eq(assessmentAttempts.id, attemptId));
        expect(exact?.same).toBe(true);
      }
    },
  );

  it('hands in just before it, and closes instead exactly at and after it', async () => {
    for (const offset of [-1, 0, 1]) {
      const { api, attemptId, cutoff } = await beginAt(0);
      control.now = new Date(cutoff + offset);
      expect((await api.submit(attemptId, 1)).data).toMatchObject(
        offset < 0
          ? { outcome: 'submitted', attempt: { endReason: 'handed_in' } }
          : { outcome: 'closed', attempt: { endReason: 'time_limit' } },
      );
      control.now = null;
      // Whichever came first, the late job leaves it alone.
      await reconcile(attemptId);
      expect(await readDecisions(attemptId)).toHaveLength(1);
    }
  });

  const closers = {
    'a page read': async (api: ReturnType<typeof quiz>, id: string) => void (await api.get(id)),
    'the start page': async (api: ReturnType<typeof quiz>) => void (await api.getStart()),
    'a new Start': async (api: ReturnType<typeof quiz>) => void (await api.start()),
    'the result page': async (api: ReturnType<typeof quiz>, id: string) =>
      void (await api.result(id)),
    'a late save': async (api: ReturnType<typeof quiz>, id: string) =>
      void (await api.save(id, 1, WRONG)),
    'the delayed job': (_api: ReturnType<typeof quiz>, id: string) => reconcile(id),
    recovery: () => recover(),
  };
  it.each(Object.keys(closers) as (keyof typeof closers)[])(
    'is enforced by %s, with and without saved answers',
    async (name) => {
      for (const answered of [true, false]) {
        const { api, attemptId, step } = await beginWith(await makeStep());
        if (answered) await api.save(attemptId, 0, RIGHT);
        // Answers that were cleared don't count as saved.
        else await api.save(attemptId, 0, { second: choose() });
        await makeOverdue(attemptId);
        await closers[name](api, attemptId);
        expect(await readAttempt(attemptId)).toMatchObject(
          answered
            ? { status: 'graded', endReason: 'time_limit', passed: true }
            : { status: 'expired', endReason: 'time_limit', passed: null, gradedAt: null },
        );
        expect(await readDecisions(attemptId)).toHaveLength(answered ? 1 : 0);
        expect(await readEvents(attemptId)).toEqual(
          answered
            ? [
                'assessment_attempt.started',
                'assessment_attempt.submitted',
                'assessment_attempt.graded',
              ]
            : ['assessment_attempt.started'],
        );
        const closed = await readAttempt(attemptId);
        await reconcile(attemptId);
        await recover();
        await api.get(attemptId);
        expect(await readAttempt(attemptId)).toEqual(closed);
        expect(await readStep(step.stepId)).toMatchObject(
          answered
            ? { status: 'passed', resultAttemptId: attemptId }
            : { status: 'available', resultAttemptId: null },
        );
      }
    },
  );
});

describe('marking', () => {
  async function handInUnmarked() {
    const started = await beginWith(await makeStep());
    await started.api.save(started.attemptId, 0, RIGHT);
    control.markingFails = true;
    const reply = await started.api.submit(started.attemptId, 1);
    expect(reply.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'waiting' } });
    expect(reply.raw).not.toContain('private-marking-detail');
    return started;
  }

  it('keeps the hand-in when marking fails, then marks it once', async () => {
    const { api, attemptId, step } = await handInUnmarked();
    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'submitted',
      awaiting: 'system',
      failureCode: null,
    });
    expect((await api.result(attemptId)).data).toMatchObject({ passed: null, next: 'system' });
    expect((await changesNothing(() => api.submit(attemptId, 1))).data?.outcome).toBe('submitted');
    await mark(attemptId, 1);
    expect(await readJobs(attemptId, 'assessment.mark_attempt')).toHaveLength(2);

    control.markingFails = false;
    // A repeated try, a skipped one and one from another generation don't count.
    await mark(attemptId, 1);
    await mark(attemptId, 3);
    await mark(attemptId, 2, { generation: 1 });
    expect((await readAttempt(attemptId)).status).toBe('submitted');
    await Promise.all([mark(attemptId, 2), mark(attemptId, 2)]);
    expect(only(await readDecisions(attemptId))).toMatchObject({ score: 100, passed: true });
    const marked = await readAttempt(attemptId);
    expect(marked).toMatchObject({ status: 'graded', passed: true, endReason: 'handed_in' });
    await mark(attemptId, 2);
    await mark(attemptId, 3);
    expect(await readAttempt(attemptId)).toEqual(marked);
    expect(await readEvents(attemptId)).toEqual([
      'assessment_attempt.started',
      'assessment_attempt.submitted',
      'assessment_attempt.graded',
    ]);
    await reconcile(attemptId);
    expect(await readStep(step.stepId)).toMatchObject({
      status: 'passed',
      resultAttemptId: attemptId,
    });
  });

  it('gives it to ops after three failed tries, and never marks it again by itself', async () => {
    const { api, attemptId, step } = await handInUnmarked();
    for (const tryNumber of [1, 2, 3]) await mark(attemptId, tryNumber);
    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'submitted',
      awaiting: 'ops',
      failureCode: 'marking_failed',
    });
    expect((await api.result(attemptId)).data).toMatchObject({ passed: null, next: 'ops' });
    control.markingFails = false;
    const before = await readAttempt(attemptId);
    for (const tryNumber of [3, 4]) await mark(attemptId, tryNumber);
    await recover();
    expect(await readAttempt(attemptId)).toEqual(before);
    expect(await readDecisions(attemptId)).toEqual([]);
    await reconcile(attemptId);
    expect(await readStep(step.stepId)).toMatchObject({ status: 'in_progress', score: null });
  });

  it('is finished by recovery when the worker stopped before its job ran', async () => {
    const { attemptId } = await handInUnmarked();
    control.markingFails = false;
    await recover();
    expect((await readAttempt(attemptId)).status).toBe('submitted');
    await database.db
      .update(assessmentAttempts)
      .set({ endedAt: sql`clock_timestamp() - interval '2 minutes'` })
      .where(eq(assessmentAttempts.id, attemptId));
    await recover();
    expect(await readAttempt(attemptId)).toMatchObject({ status: 'graded', passed: true });
    await mark(attemptId, 1);
    expect(await readDecisions(attemptId)).toHaveLength(1);
  });
});

describe('recovery', () => {
  it('carries on past an attempt that fails, and tries it again on a later pass', async () => {
    const [bad, good] = [await beginWith(await makeStep()), await beginWith(await makeStep())];
    for (const { attemptId } of [bad, good]) await makeOverdue(attemptId);
    await database.db.delete(assessmentRecoveryProgress);
    const real = target.deps.seams.assessmentAccess;
    const access: AssessmentAccess = {
      ...real,
      assertCanContinue: (tx, input) =>
        input.attemptId === bad.attemptId
          ? Promise.reject(new Error('private-recovery-detail'))
          : real.assertCanContinue(tx, input),
    };
    // One attempt in each pass, so only the saved position can get past the bad one.
    await expect(recover({ access, limit: 1 })).rejects.toThrow(
      /^Some quiz attempts could not be recovered$/,
    );
    expect(only(await database.db.select().from(assessmentRecoveryProgress))).toMatchObject({
      lastAttemptId: bad.attemptId,
    });
    expect((await readAttempt(bad.attemptId)).status).toBe('in_progress');
    await recover({ access, limit: 1 });
    expect((await readAttempt(good.attemptId)).status).toBe('expired');
    // An empty page starts the list again.
    await recover({ access, limit: 1 });
    expect(only(await database.db.select().from(assessmentRecoveryProgress))).toMatchObject({
      lastAttemptId: null,
    });
    await recover();
    expect((await readAttempt(bad.attemptId)).status).toBe('expired');
  });

  it('leaves an erased expert’s attempt alone, and still recovers the others', async () => {
    const [erased, other] = [await beginWith(await makeStep()), await beginWith(await makeStep())];
    for (const { api, attemptId } of [erased, other]) {
      await api.save(attemptId, 0, RIGHT);
      await makeOverdue(attemptId);
    }
    await database.db.transaction((tx) =>
      eraseExpertPersonalData(tx, erased.step.expert.id, { actorUserId: null }),
    );
    const before = await readAttempt(erased.attemptId);
    expect(before.responses).toEqual({});
    await recover();
    await reconcile(erased.attemptId);
    await mark(erased.attemptId, 1);
    expect(await readAttempt(erased.attemptId)).toEqual(before);
    expect((await readAttempt(other.attemptId)).status).toBe('graded');
    const input = { attemptId: erased.attemptId };
    await expect(
      getAttempt(target.deps, erased.step.expert.id, input.attemptId),
    ).rejects.toMatchObject({ reason: 'not_found' });
    expect((await erased.api.get(erased.attemptId)).error?.data.reason).toBe('signed_out');
  });

  it('checks again after its lock when the expert is erased after it was found', async () => {
    const { api, attemptId, step } = await beginWith(await makeStep());
    await api.save(attemptId, 0, RIGHT);
    await makeOverdue(attemptId);
    await raceErasure(database, 'before', step.expert.id, (db) => recover({ db }), {
      writerLock: userForNoKeyUpdate,
    });
    expect(await readAttempt(attemptId)).toMatchObject({ status: 'in_progress', responses: {} });
    expect(await readDecisions(attemptId)).toEqual([]);
  });
});

describe('races', () => {
  type Started = Awaited<ReturnType<typeof beginWith>>;
  const depsOn = (db: Db) => ({ ...target.deps, db });
  const saveOn =
    ({ step, attemptId }: Started, baseRevision: number, changes: AnswerChanges) =>
    (db: Db) =>
      saveAnswers(depsOn(db), step.expert.id, {
        attemptId,
        saveId: newId(),
        baseRevision,
        changes,
      });
  const submitOn =
    ({ step, attemptId }: Started, revision: number) =>
    (db: Db) =>
      submitAttempt(depsOn(db), step.expert.id, { attemptId, revision });
  /** Both use the expert's row, and the second must be seen waiting for the first. */
  const onExpert = <A, B>(
    { step }: Started,
    first: (db: Db) => Promise<A>,
    second: (db: Db) => Promise<B>,
  ) =>
    lockRace(database, {
      first,
      pauseAfter: userForNoKeyUpdate,
      userId: step.expert.id,
      second,
      waitsOn: userForNoKeyUpdate,
    });

  it('makes one attempt when two Starts run together', async () => {
    const step = await makeStep();
    const start = (db: Db) =>
      startAttempt(depsOn(db), step.expert.id, {
        target: { kind: 'application_step', applicationStepId: step.stepId },
        requestId: newId(),
      });
    const [a, b] = await lockRace(database, {
      first: start,
      pauseAfter: userForNoKeyUpdate,
      userId: step.expert.id,
      second: start,
      waitsOn: userForNoKeyUpdate,
    });
    expect(a.attemptId).not.toBeNull();
    expect(b.attemptId).toBe(a.attemptId);
  });

  it('hands in once when two Submits run together', async () => {
    const started = await beginWith(await makeStep());
    await started.api.save(started.attemptId, 0, RIGHT);
    const replies = await onExpert(started, submitOn(started, 1), submitOn(started, 1));
    for (const reply of replies) {
      expect(reply).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    }
    expect(await readDecisions(started.attemptId)).toHaveLength(1);
    expect(await readJobs(started.attemptId)).toHaveLength(3);
  });

  it('never loses or adds an answer when a save and a Submit run together', async () => {
    const saveFirst = await beginWith(await makeStep());
    const [saved, submitted] = await onExpert(
      saveFirst,
      saveOn(saveFirst, 0, RIGHT),
      submitOn(saveFirst, 0),
    );
    expect(saved.outcome).toBe('saved');
    expect(submitted).toMatchObject({
      outcome: 'stale',
      attempt: { state: 'open', revision: 1, answers: RIGHT },
    });

    const submitFirst = await beginWith(await makeStep());
    const [counted, late] = await onExpert(
      submitFirst,
      submitOn(submitFirst, 0),
      saveOn(submitFirst, 0, RIGHT),
    );
    expect(counted).toMatchObject({ outcome: 'submitted', attempt: { revision: 0 } });
    expect(late).toMatchObject({ outcome: 'closed', attempt: { revision: 0, answers: {} } });
  });

  it('counts only saved answers when the cutoff job runs with a save or a Submit', async () => {
    for (const command of ['save', 'submit'] as const) {
      for (const jobFirst of [true, false]) {
        const started = await beginWith(await makeStep());
        await started.api.save(started.attemptId, 0, RIGHT);
        await makeOverdue(started.attemptId);
        if (!jobFirst) {
          // Exactly the cutoff, so the page closes it rather than changing it.
          const { dueAt } = await readAttempt(started.attemptId);
          control.now = new Date(Math.ceil((dueAt?.getTime() ?? 0) + 5_001));
        }
        const page: (db: Db) => Promise<{ outcome: string; attempt: object }> =
          command === 'save' ? saveOn(started, 1, WRONG) : submitOn(started, 1);
        const job = (db: Db) => reconcile(started.attemptId, db);
        const reply = jobFirst
          ? (await onExpert(started, job, page))[1]
          : (await onExpert(started, page, job))[0];
        control.now = null;
        expect(reply).toMatchObject({
          outcome: 'closed',
          attempt: { state: 'passed', endReason: 'time_limit', revision: 1, answers: RIGHT },
        });
        expect(await readDecisions(started.attemptId)).toHaveLength(1);
      }
    }
  });

  it('waits for the attempt row before reading what was saved', async () => {
    const started = await beginWith(await makeStep());
    const [, read] = await lockRace(database, {
      first: (db) =>
        db.transaction((tx) =>
          tx
            .update(assessmentAttempts)
            .set({ dueAt: sql`clock_timestamp() - interval '1 minute'` })
            .where(eq(assessmentAttempts.id, started.attemptId)),
        ),
      second: (db) => getAttempt(depsOn(db), started.step.expert.id, started.attemptId),
      waitsOn: attemptForNoKeyUpdate,
    });
    expect(read.progress).toMatchObject({ state: 'no_result', endReason: 'time_limit' });
  });

  it.each(['start', 'save', 'submit'] as const)(
    'checks access again after its locks when it is lost during %s',
    async (command) => {
      const losses = [
        [
          applicationForNoKeyUpdate,
          (db: Db, step: Started['step']) =>
            db.transaction((tx) => withdraw(tx, step.applicationId)),
        ],
        [
          stepForNoKeyUpdate,
          (db: Db, step: Started['step']) =>
            db.transaction((tx) => setStepStatus(tx, step.stepId, 'waived')),
        ],
        [
          userForNoKeyUpdate,
          (db: Db, step: Started['step']) =>
            db.transaction(async (tx) => {
              await lockExpertsForPersonalData(tx, [step.expert.id]);
              await tx
                .update(expertProfiles)
                .set({ poolStatus: 'blocked' })
                .where(eq(expertProfiles.userId, step.expert.id));
            }),
        ],
      ] as const;
      for (const [waitsOn, lose] of losses) {
        const step = await makeStep();
        const started = command === 'start' ? null : await beginWith(step);
        const before = {
          attempts: await database.db
            .select()
            .from(assessmentAttempts)
            .where(eq(assessmentAttempts.expertId, step.expert.id)),
          limits: await database.db.select().from(rateLimits).orderBy(rateLimits.keyHash),
        };
        const run = async (db: Db): Promise<unknown> => {
          if (started === null) {
            const reply = await startAttempt(depsOn(db), step.expert.id, {
              target: { kind: 'application_step', applicationStepId: step.stepId },
              requestId: newId(),
            });
            expect(reply.start.state.status).toBe('blocked');
            return reply.attemptId;
          }
          const reply = await (
            command === 'save' ? saveOn(started, 0, RIGHT) : submitOn(started, 0)
          )(db);
          return reply.outcome;
        };
        const [, outcome] = await lockRace(database, {
          first: async (db) => {
            await lose(db, step);
          },
          second: run,
          waitsOn,
        });
        expect(outcome).toBe(command === 'start' ? null : 'access_ended');
        expect({
          attempts: await database.db
            .select()
            .from(assessmentAttempts)
            .where(eq(assessmentAttempts.expertId, step.expert.id)),
          limits: await database.db.select().from(rateLimits).orderBy(rateLimits.keyHash),
        }).toEqual(before);
      }
    },
  );

  it.each(['start', 'save', 'submit', 'mark'] as const)(
    'orders erasure and %s on the expert row, both ways',
    async (command) => {
      for (const when of ['before', 'after'] as const) {
        control.markingFails = false;
        const step = await makeStep();
        const started = command === 'start' ? null : await beginWith(step);
        if (started !== null) await started.api.save(started.attemptId, 0, RIGHT);
        if (started !== null && command === 'mark') {
          control.markingFails = true;
          await started.api.submit(started.attemptId, 1);
          control.markingFails = false;
        }
        const run = (db: Db): Promise<unknown> => {
          if (started === null) {
            return startAttempt(depsOn(db), step.expert.id, {
              target: { kind: 'application_step', applicationStepId: step.stepId },
              requestId: newId(),
            });
          }
          if (command === 'save') return saveOn(started, 1, WRONG)(db);
          if (command === 'submit') return submitOn(started, 1)(db);
          return mark(started.attemptId, 1, { db });
        };
        const writer = (db: Db) =>
          when === 'before' && command !== 'mark'
            ? expect(run(db)).rejects.toMatchObject({ reason: 'not_found' })
            : run(db);
        await raceErasure(database, when, step.expert.id, writer, {
          writerLock: userForNoKeyUpdate,
        });
        const rows = await database.db
          .select()
          .from(assessmentAttempts)
          .where(eq(assessmentAttempts.expertId, step.expert.id));
        expect(rows).toHaveLength(when === 'before' && command === 'start' ? 0 : 1);
        for (const row of rows) {
          expect(row.responses).toEqual({});
          if (when === 'before') {
            expect(row.status).toBe(command === 'mark' ? 'submitted' : 'in_progress');
          }
        }
      }
    },
  );
});

describe('access and privacy', () => {
  it('refuses everyone but the owner, and changes nothing', async () => {
    const { attemptId, step } = await beginWith(await makeStep());
    await makeOverdue(attemptId);
    const stranger = await insertAccount(database.db, 'expert');
    const ops = await insertAccount(database.db, 'ops');
    const callers = [
      [new TestBrowser(target), 'expert', 'signed_out'],
      [await signIn(ops, 'ops'), 'ops', 'wrong_role'],
      // Each site has its own cookie, so this isn't a session on the ops site.
      [await signIn(step.expert), 'ops', 'signed_out'],
      [await signIn(stranger), 'expert', 'not_found'],
    ] as const;
    const stepTarget = { kind: 'application_step', applicationStepId: step.stepId };
    await changesNothing(async () => {
      for (const [browser, site, reason] of callers) {
        const call = (path: string, input: object) =>
          browser.mutate<StartResult & StartView>(site, `assessments.delivery.${path}`, input);
        for (const [path, input] of [
          ['getAttempt', { attemptId }],
          ['getResult', { attemptId }],
          ['submit', { attemptId, revision: 0 }],
          ['saveAnswers', { attemptId, saveId: newId(), baseRevision: 0, changes: RIGHT }],
        ] as const) {
          const reply = await call(path, input);
          expect([path, reply.error?.data.reason]).toEqual([path, reason]);
        }
        const opened = await call('getStart', { target: stepTarget });
        const started = await call('start', { target: stepTarget, requestId: newId() });
        if (reason !== 'not_found') {
          expect(opened.error?.data.reason).toBe(reason);
          expect(started.error?.data.reason).toBe(reason);
          continue;
        }
        for (const view of [opened.data, started.data?.start]) {
          expect(view).toMatchObject({
            state: { status: 'blocked', reason: 'not_found' },
            assessment: null,
            latestAttemptId: null,
            applicationId: null,
          });
        }
        expect(started.data?.attemptId).toBeNull();
      }
    });
  });

  it('refuses a suspended expert over HTTP and in the service', async () => {
    const { api, attemptId, step } = await beginWith(await makeStep());
    await makeOverdue(attemptId);
    await database.db
      .update(users)
      .set({ status: 'suspended' })
      .where(eq(users.id, step.expert.id));
    await changesNothing(async () => {
      expect((await api.get(attemptId)).error?.data.reason).toBe('signed_out');
      expect((await api.getStart()).error?.data.reason).toBe('signed_out');
      await expect(getAttempt(target.deps, step.expert.id, attemptId)).rejects.toMatchObject({
        reason: 'not_found',
      });
    });
    // The server still enforces the time limit.
    await reconcile(attemptId);
    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'expired',
      endReason: 'access_ended',
    });
  });

  it.each(['closed application', 'locked step', 'waived step'] as const)(
    'shows saved answers but changes nothing on a %s, even when time is up',
    async (loss) => {
      const { api, attemptId, step } = await beginWith(await makeStep());
      await api.save(attemptId, 0, RIGHT);
      if (loss === 'closed application') await withdraw(database.db, step.applicationId);
      else {
        const status = loss === 'locked step' ? 'locked' : 'waived';
        await setStepStatus(database.db, step.stepId, status);
      }
      for (const overdue of [false, true]) {
        if (overdue) await makeOverdue(attemptId);
        await changesNothing(async () => {
          expect((await api.get(attemptId)).data?.progress).toMatchObject({
            state: 'access_ended',
            answers: RIGHT,
          });
          expect((await api.save(attemptId, 1, WRONG)).data?.outcome).toBe('access_ended');
          expect((await api.submit(attemptId, 1)).data?.outcome).toBe('access_ended');
          expect((await api.result(attemptId)).data).toMatchObject({
            passed: null,
            next: 'ops',
            startPath: null,
          });
          const start = (await api.start()).data;
          expect(start?.attemptId).toBeNull();
          expect(['blocked', 'ops_required']).toContain(start?.start.state.status);
          expect((await api.getStart()).data?.state).toEqual(start?.start.state);
        });
      }
      await reconcile(attemptId);
      expect((await readAttempt(attemptId)).status).not.toBe('in_progress');
    },
  );

  it('refuses a locked step before it starts', async () => {
    const step = await makeStep({ state: 'locked' });
    const api = quiz(await signIn(step.expert), step.stepId);
    await changesNothing(async () => {
      for (const view of [(await api.getStart()).data, (await api.start()).data?.start]) {
        expect(view).toMatchObject({
          state: { status: 'blocked', reason: 'step_locked' },
          assessment: null,
        });
      }
    });
  });

  it.each([
    ['a written test', { assessmentKind: 'written' }, 'version_not_available'],
    ['an interview', { assessmentKind: 'video_interview' }, 'version_not_available'],
    ['a project test', { stepKind: 'project_test' }, 'consent_required'],
  ] as const)(
    'refuses %s everywhere, even one that is open and overdue',
    async (_name, options, reason) => {
      const step = await makeStep(options);
      const attemptId = newId();
      await database.db.insert(assessmentAttempts).values({
        ...attemptValues(step, attemptId),
        dueAt: sql`clock_timestamp() - interval '1 minute'`,
      });
      const browser = await signIn(step.expert);
      const api = quiz(browser, step.stepId);
      await changesNothing(async () => {
        for (const view of [(await api.getStart()).data, (await api.start()).data?.start]) {
          expect(view).toMatchObject({
            state: { status: 'blocked', reason },
            assessment: null,
            latestAttemptId: null,
            applicationId: null,
          });
        }
        for (const reply of [
          await api.get(attemptId),
          await api.save(attemptId, 0, RIGHT),
          await api.submit(attemptId, 0),
          await api.result(attemptId),
        ]) {
          expect(reply.error?.data.reason).toBe('not_found');
        }
        const list = await browser.query<MyAssessments>(
          'expert',
          'assessments.delivery.listMine',
          {},
        );
        expect(list.data).toEqual({ nextCursor: null, steps: [], attempts: [] });
      });
      // Reconcile may update the step, but nothing closes or marks the attempt.
      const before = await readAttempt(attemptId);
      await recover();
      await mark(attemptId, 1);
      await reconcile(attemptId);
      expect(await readAttempt(attemptId)).toEqual(before);

      // It also can't be linked from, or replaced by, a quiz on another application.
      const other = await makeStep({
        expert: step.expert,
        ...('stepKind' in options ? { quiz: step } : {}),
      });
      const blocked = (await quiz(browser, other.stepId).start()).data;
      expect(JSON.stringify(blocked)).not.toContain(attemptId);
      expect(await readAttempt(attemptId)).toEqual(before);
    },
  );

  it('refuses a project requirement before any write', async () => {
    const step = await makeStep();
    const browser = await signIn(step.expert);
    const requirement = {
      kind: 'project_requirement',
      projectId: newId(),
      assessmentId: step.assessmentId,
      consent: { kind: 'offer', id: newId() },
    };
    await changesNothing(async () => {
      const reply = await browser.mutate<StartResult>('expert', 'assessments.delivery.start', {
        target: requirement,
        requestId: newId(),
      });
      expect(reply.data).toMatchObject({
        attemptId: null,
        start: { state: { status: 'blocked', reason: 'consent_required' }, assessment: null },
      });
    });
  });

  it('gives identical replies before marking, whatever the correct answers are', async () => {
    const otherKey = structuredClone(content);
    for (const item of otherKey.items) item.correctOptionIds = ['c'];
    const replies: string[][] = [];
    for (const version of [content, otherKey]) {
      const step = await makeStep({ rules: { content: version } });
      const api = quiz(await signIn(step.expert), step.stepId);
      const opened = await api.getStart();
      const started = await api.start();
      const attemptId = started.data?.attemptId ?? '';
      const open = [
        opened,
        started,
        await api.get(attemptId),
        await api.save(attemptId, 0, RIGHT),
        await api.save(attemptId, 1, { first: choose('missing') }),
        await api.result(attemptId),
      ];
      const submitted = await api.submit(attemptId, 1);
      const result = await api.result(attemptId);
      for (const { raw } of [...open, submitted, result]) {
        expect(raw).not.toMatch(/correct|points|"score"|finalScore|autoScore|grading|lastSave/i);
      }
      replies.push(
        open.map(({ raw }) =>
          raw
            .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'ID')
            .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME'),
        ),
      );
    }
    expect(replies[0]).toEqual(replies[1]);
  });
});

/*
 * The rules the quiz pages depend on. Every racing call goes through HTTP on
 * its own connection, and lockRace must see the second wait for the first.
 */
type Api = ReturnType<typeof quiz>;

async function beginOnline(options: Parameters<typeof makeStep>[0] = {}) {
  const step = await makeStep(options);
  const browser = await signIn(step.expert);
  const api = quiz(browser, step.stepId);
  const attemptId = (await api.start()).data?.attemptId;
  if (attemptId == null) throw new Error('Start failed');
  return { step, browser, api, attemptId };
}
type Online = Awaited<ReturnType<typeof beginOnline>>;

const overHttp =
  <T>({ browser }: Online, run: (api: Api) => Promise<T>) =>
  (db: Db) =>
    withTestReplica(db, browser, (replica) => run(quiz(replica)));

/** `afterFirst` is every row as the first call left it, read just before it commits. */
async function raceOnExpert<A, B>(
  online: Online,
  first: (db: Db) => Promise<A>,
  second: (db: Db) => Promise<B>,
) {
  let afterFirst: Awaited<ReturnType<typeof readEverything>> | undefined;
  const [a, b] = await lockRace(database, {
    first,
    pauseAfter: userForNoKeyUpdate,
    userId: online.step.expert.id,
    inspectFirst: async (tx) => {
      afterFirst = await readEverything(tx);
    },
    second,
    waitsOn: userForNoKeyUpdate,
  });
  if (afterFirst === undefined) throw new Error('The first call was not inspected');
  return { first: a, second: b, afterFirst };
}

/** The whole reply apart from the server's clock. */
const withoutClock = ({ data }: { data: unknown }) =>
  JSON.parse(
    JSON.stringify(data, (key, value: unknown) => (key === 'serverNow' ? undefined : value)),
  ) as unknown;

type DecisionFailure = { sqlState: 'P0001' | '40001' | '40P01'; times: number };
const ALWAYS: DecisionFailure = { sqlState: 'P0001', times: 1_000 };

/** Fails that many tries to save a decision, and counts every try. */
async function withFailingDecisions<T>(
  { sqlState, times }: DecisionFailure,
  run: () => Promise<T>,
): Promise<{ result: T; tries: number }> {
  const client = database.db.$client;
  await client`CREATE SEQUENCE public.test_decision_tries`;
  // A sequence isn't rolled back, so it counts every try.
  await client.unsafe(`CREATE FUNCTION public.fail_test_decision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('public.test_decision_tries') <= ${times} THEN
        RAISE EXCEPTION 'private-decision-detail' USING ERRCODE = '${sqlState}';
      END IF;
      RETURN NEW;
    END $$`);
  await client`CREATE TRIGGER fail_test_decision BEFORE INSERT ON assessment_decisions
    FOR EACH ROW EXECUTE FUNCTION public.fail_test_decision()`;
  try {
    const result = await run();
    const [row] = await client<{ tries: string }[]>`
      SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS tries
      FROM public.test_decision_tries`;
    return { result, tries: Number(row?.tries) };
  } finally {
    await client`DROP TRIGGER fail_test_decision ON assessment_decisions`;
    await client`DROP FUNCTION public.fail_test_decision()`;
    await client`DROP SEQUENCE public.test_decision_tries`;
  }
}

/** Start, the check at the cutoff, and one for the end of the attempt. */
async function expectMarkedOnce(attemptId: string) {
  expect(await readDecisions(attemptId)).toHaveLength(1);
  expect(await readEvents(attemptId)).toEqual([
    'assessment_attempt.started',
    'assessment_attempt.submitted',
    'assessment_attempt.graded',
  ]);
  expect(await readJobs(attemptId)).toHaveLength(3);
  expect(await readJobs(attemptId, 'assessment.mark_attempt')).toEqual([]);
}

describe('after the server accepts a hand-in', () => {
  it.each([
    ['passed', RIGHT, false],
    ['not_passed', WRONG, false],
    ['waiting', RIGHT, true],
  ] as const)(
    'closes a new save that waited for it, and stays %s',
    async (state, answers, markingFails) => {
      const online = await beginOnline();
      const { api, attemptId } = online;
      await api.save(attemptId, 0, answers);
      control.markingFails = markingFails;
      const race = await raceOnExpert(
        online,
        overHttp(online, (page) => page.submit(attemptId, 1)),
        overHttp(online, (page) => page.save(attemptId, 1, { first: choose('c') })),
      );
      expect(race.first.data).toMatchObject({ outcome: 'submitted', attempt: { state } });
      expect(race.second.data?.outcome).toBe('closed');
      expect(race.second.data?.attempt).toMatchObject({
        attemptId,
        state,
        endReason: 'handed_in',
        revision: 1,
        answers,
      });
      expect(withoutClock({ data: race.second.data?.attempt })).toEqual(
        withoutClock({ data: race.first.data?.attempt }),
      );
      expect(await readEverything()).toEqual(race.afterFirst);

      // Late reads, including a new Start page, never show it as open again.
      await changesNothing(async () => {
        expect((await api.get(attemptId)).data?.progress.state).toBe(state);
        expect((await api.result(attemptId)).data?.attempt.state).toBe(state);
        expect((await api.getStart()).data?.state.status).not.toBe('resume');
      });
    },
  );

  it('hands in only the reviewed revision when a save finishes first', async () => {
    for (const reviewed of [1, 2]) {
      const online = await beginOnline();
      const { api, attemptId } = online;
      await api.save(attemptId, 0, RIGHT);
      const race = await raceOnExpert(
        online,
        overHttp(online, (page) => page.save(attemptId, 1, WRONG)),
        overHttp(online, (page) => page.submit(attemptId, reviewed)),
      );
      expect(race.first.data).toMatchObject({ outcome: 'saved', attempt: { revision: 2 } });
      if (reviewed === 1) {
        expect(race.second.data).toMatchObject({
          outcome: 'stale',
          attempt: { state: 'open', revision: 2, answers: WRONG },
        });
        expect(await readEverything()).toEqual(race.afterFirst);
      } else {
        expect(race.second.data).toMatchObject({
          outcome: 'submitted',
          attempt: { state: 'not_passed', revision: 2, answers: WRONG },
        });
        await expectMarkedOnce(attemptId);
      }
    }
  });

  it('answers only an exact repeat of the last save, and changes nothing', async () => {
    const online = await beginOnline();
    const { api, attemptId } = online;
    const [older, last] = [newId(), newId()];
    const olderChanges: AnswerChanges = { first: choose('a') };
    await api.save(attemptId, 0, olderChanges, older);
    await api.save(attemptId, 1, RIGHT, last);

    // The exact repeat also waits for the hand-in, so it can't return an open attempt.
    const race = await raceOnExpert(
      online,
      overHttp(online, (page) => page.submit(attemptId, 2)),
      overHttp(online, (page) => page.save(attemptId, 1, RIGHT, last)),
    );
    const counted = { attemptId, state: 'passed', endReason: 'handed_in', revision: 2 };
    expect(race.second.data).toMatchObject({
      outcome: 'saved',
      attempt: { ...counted, answers: RIGHT },
    });
    expect(await readEverything()).toEqual(race.afterFirst);

    await changesNothing(async () => {
      expect((await api.save(attemptId, 1, RIGHT, last)).data).toMatchObject({
        outcome: 'saved',
        attempt: counted,
      });
      const changed: [number, AnswerChanges][] = [
        [2, RIGHT],
        [0, RIGHT],
        [1, WRONG],
        [1, { first: RIGHT['first'] ?? null }],
        [1, { ...RIGHT, first: null }],
        [1, {}],
      ];
      // Changing anything means it isn't the last save. Neither is an older exact
      // request or a new one. They are all too late.
      const tooLate = [
        await api.save(attemptId, 0, olderChanges, older),
        await api.save(attemptId, 2, WRONG),
        await api.save(attemptId, 0, WRONG),
      ];
      for (const [revision, changes] of changed) {
        tooLate.push(await api.save(attemptId, revision, changes, last));
      }
      for (const reply of tooLate) {
        expect(reply.data).toMatchObject({
          outcome: 'closed',
          attempt: { ...counted, answers: RIGHT },
        });
      }
    });
  });

  it('hands in and marks once when a reply is lost and when two Submits race', async () => {
    const lost = await beginOnline();
    await lost.api.save(lost.attemptId, 0, RIGHT);
    // This reply is never used, as if it was lost.
    await lost.api.submit(lost.attemptId, 1);
    const again = await changesNothing(() => lost.api.submit(lost.attemptId, 1));
    expect(again.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });

    const raced = await beginOnline();
    await raced.api.save(raced.attemptId, 0, RIGHT);
    const submit = overHttp(raced, (page) => page.submit(raced.attemptId, 1));
    const race = await raceOnExpert(raced, submit, submit);
    expect(race.second.data?.outcome).toBe('submitted');
    expect(withoutClock(race.second)).toEqual(withoutClock(race.first));
    expect(await readEverything()).toEqual(race.afterFirst);

    for (const { attemptId, step } of [lost, raced]) {
      await expectMarkedOnce(attemptId);
      for (let delivery = 0; delivery < 3; delivery += 1) await reconcile(attemptId);
      expect(await readResults(step.expert.id)).toHaveLength(1);
      expect((await readEvents(step.stepId)).filter((type) => type === 'step.completed')).toEqual([
        'step.completed',
      ]);
    }
  });

  it('keeps the permanent state after an older open reply arrives late', async () => {
    const online = await beginOnline();
    const { api, attemptId } = online;
    await api.save(attemptId, 0, RIGHT);
    const race = await raceOnExpert(
      online,
      overHttp(online, (page) => page.get(attemptId)),
      overHttp(online, (page) => page.submit(attemptId, 1)),
    );
    // The page gets this older reply only now. The server can't take it back.
    expect(race.first.data?.progress).toMatchObject({ state: 'open', revision: 1 });
    expect(race.second.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    await changesNothing(async () => {
      expect((await api.get(attemptId)).data?.progress.state).toBe('passed');
      expect((await api.result(attemptId)).data?.attempt.state).toBe('passed');
      expect((await api.save(attemptId, 1, WRONG)).data).toMatchObject({
        outcome: 'closed',
        attempt: { state: 'passed', revision: 1, answers: RIGHT },
      });
    });
  });

  it('saves nothing if the hand-in rolls back, and hands in once when it is tried again', async () => {
    const failed = await beginOnline();
    await failed.api.save(failed.attemptId, 0, RIGHT);
    const before = await readEverything();
    const { result } = await withFailingDecisions(ALWAYS, () =>
      failed.api.submit(failed.attemptId, 1),
    );
    expect(result.status).toBe(500);
    expect(result.data).toBeUndefined();
    expect(result.raw).not.toMatch(/private-decision-detail|passed|handed_in/);
    expect(await readEverything()).toEqual(before);
    expect((await failed.api.get(failed.attemptId)).data?.progress.state).toBe('open');
    const retried = await failed.api.submit(failed.attemptId, 1);
    expect(retried.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    await expectMarkedOnce(failed.attemptId);

    // The server tries a database conflict again by itself.
    const conflicted = await beginOnline();
    await conflicted.api.save(conflicted.attemptId, 0, RIGHT);
    const conflict = await withFailingDecisions({ sqlState: '40001', times: 1 }, () =>
      conflicted.api.submit(conflicted.attemptId, 1),
    );
    expect(conflict.tries).toBe(2);
    expect(conflict.result.data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', revision: 1 },
    });
    await expectMarkedOnce(conflicted.attemptId);
  });
});

/** An open attempt with one save. `saveId` is the ID of that save. */
async function beginSaved(answers: AnswerChanges = RIGHT) {
  const online = await beginOnline();
  const saveId = newId();
  await online.api.save(online.attemptId, 0, answers, saveId);
  return { ...online, saveId };
}
type Saved = Awaited<ReturnType<typeof beginSaved>>;

/** The same, with a cutoff a minute ago, on a whole second. */
async function beginDue(answered: boolean) {
  const online = await beginSaved(answered ? RIGHT : {});
  await setDue(
    online.attemptId,
    sql`date_trunc('second', clock_timestamp()) - interval '1 minute'`,
  );
  const { dueAt } = await readAttempt(online.attemptId);
  if (dueAt === null) throw new Error('Expected a deadline');
  return { ...online, cutoff: dueAt.getTime() + 5_000 };
}

/** The last save's ID and revision, but with an answer that nothing else saves. */
const OTHER: AnswerChanges = { first: choose('c') };
const changedRepeat =
  ({ attemptId, saveId }: Saved) =>
  (page: Api) =>
    page.save(attemptId, 0, OTHER, saveId);

/** Ways to lose access, and the lock a page call waits for while each one happens. */
type Loss = {
  waitsOn: RegExp;
  lose: (tx: Tx, step: Online['step']) => Promise<unknown>;
};
const lockOwner = (tx: Tx, { expert }: Online['step']) =>
  lockExpertsForPersonalData(tx, [expert.id]);
const losses = {
  'a closed application': {
    waitsOn: applicationForNoKeyUpdate,
    lose: (tx, step) => withdraw(tx, step.applicationId),
  },
  'a waived step': {
    waitsOn: stepForNoKeyUpdate,
    lose: (tx, step) => setStepStatus(tx, step.stepId, 'waived'),
  },
  'a locked step': {
    waitsOn: stepForNoKeyUpdate,
    lose: (tx, step) => setStepStatus(tx, step.stepId, 'locked'),
  },
  'a blocked profile': {
    waitsOn: userForNoKeyUpdate,
    lose: async (tx, step) => {
      await lockOwner(tx, step);
      await tx
        .update(expertProfiles)
        .set({ poolStatus: 'blocked' })
        .where(eq(expertProfiles.userId, step.expert.id));
    },
  },
  'a closed account': {
    waitsOn: userForNoKeyUpdate,
    lose: async (tx, step) => {
      await lockOwner(tx, step);
      await tx.update(users).set({ status: 'deactivated' }).where(eq(users.id, step.expert.id));
    },
  },
} satisfies Record<string, Loss>;
const lossNames = Object.keys(losses) as (keyof typeof losses)[];

/** Loses access while `second` waits. It must leave every row as the loss left it. */
async function loseAccessFirst<T>(
  online: Online,
  name: keyof typeof losses,
  second: (db: Db) => Promise<T>,
): Promise<T> {
  const { waitsOn, lose }: Loss = losses[name];
  let afterLoss: Awaited<ReturnType<typeof readEverything>> | undefined;
  const [, result] = await lockRace(database, {
    first: (db) => db.transaction(async (tx) => void (await lose(tx, online.step))),
    inspectWhileBlocked: async (tx) => {
      afterLoss = await readEverything(tx);
    },
    second,
    waitsOn,
  });
  expect(afterLoss).toBeDefined();
  expect(await readEverything()).toEqual(afterLoss);
  return result;
}

const closedAsDue = {
  state: 'passed',
  endReason: 'time_limit',
  revision: 1,
  answers: RIGHT,
};

/** Every way to close an overdue attempt. Page calls return its progress, others null. */
const dueCalls = {
  'a new save': (due: Saved) =>
    overHttp(due, async (page) => {
      const { data } = await page.save(due.attemptId, 1, WRONG);
      expect(data?.outcome).toBe('closed');
      return data?.attempt;
    }),
  'a changed repeat': (due: Saved) =>
    overHttp(due, async (page) => {
      const { data } = await changedRepeat(due)(page);
      expect(data?.outcome).toBe('closed');
      return data?.attempt;
    }),
  Submit: (due: Saved) =>
    overHttp(due, async (page) => {
      const { data } = await page.submit(due.attemptId, 1);
      expect(data?.outcome).toBe('closed');
      return data?.attempt;
    }),
  'a result read': (due: Saved) =>
    overHttp(due, async (page) => (await page.result(due.attemptId)).data?.attempt),
  'an attempt read': (due: Saved) =>
    overHttp(due, async (page) => (await page.get(due.attemptId)).data?.progress),
  'the cutoff job': (due: Saved) => async (db: Db) => {
    await reconcile(due.attemptId, db);
    return null;
  },
  recovery: (_due: Saved) => async (db: Db) => {
    await recover({ db });
    return null;
  },
} satisfies Record<string, (due: Saved) => (db: Db) => Promise<object | null | undefined>>;
type DueCall = keyof typeof dueCalls;
type DueRun = (db: Db) => Promise<object | null | undefined>;

/** The first call closes it once. The second must be seen waiting, and must agree. */
async function raceDue(first: DueCall, second: DueCall) {
  // Recovery handles every overdue attempt, so leave it only this one.
  if (first === 'recovery' || second === 'recovery') await recoverEverything();
  const due = await beginDue(true);
  const { attemptId, step } = due;
  const run = (name: DueCall): DueRun => dueCalls[name](due);
  const race = await raceOnExpert(due, run(first), run(second));
  for (const [name, progress] of [
    [first, race.first],
    [second, race.second],
  ] as const) {
    if (name === 'the cutoff job' || name === 'recovery') expect(progress).toBeNull();
    else expect([name, progress]).toEqual([name, expect.objectContaining(closedAsDue)]);
  }

  const before = race.afterFirst;
  const now = await readEverything();
  if (second === 'the cutoff job') {
    // The close is already saved. The job may only update this step and result.
    const { steps, results, events: newEvents, jobs: newJobs } = now;
    const { events: oldEvents, jobs: oldJobs } = before;
    expect({ ...now, steps: [], results: [], events: [], jobs: [] }).toEqual({
      ...before,
      steps: [],
      results: [],
      events: [],
      jobs: [],
    });
    expect(steps.filter(({ id }) => id !== step.stepId)).toEqual(
      before.steps.filter(({ id }) => id !== step.stepId),
    );
    expect(results.filter(({ expertId }) => expertId !== step.expert.id)).toEqual(before.results);
    const eventIds = new Set(oldEvents.map(({ id }) => id));
    const jobIds = new Set(oldJobs.map(({ id }) => id));
    expect(newEvents.filter(({ id }) => eventIds.has(id))).toEqual(oldEvents);
    expect(newJobs.filter(({ id }) => jobIds.has(id))).toEqual(oldJobs);
    expect(
      newEvents
        .filter(({ id }) => !eventIds.has(id))
        .map(({ type, subjectId }) => [type, subjectId]),
    ).toEqual([['step.completed', step.stepId]]);
    expect(newJobs.filter(({ id }) => !jobIds.has(id)).map(({ jobName }) => jobName)).toEqual([
      'notification.dispatch',
    ]);
  } else {
    expect(now).toEqual(before);
  }
  await expectMarkedOnce(attemptId);

  // Whoever came first, the real job ends with the same step and one result.
  for (let delivery = 0; delivery < 2; delivery += 1) await reconcile(attemptId);
  expect(await readStep(step.stepId)).toMatchObject({
    status: 'passed',
    resultAttemptId: attemptId,
    score: 100,
  });
  expect(only(await readResults(step.expert.id))).toMatchObject({
    status: 'passed',
    sourceAttemptId: attemptId,
    score: 100,
  });
  expect((await readEvents(step.stepId)).filter((type) => type === 'step.completed')).toEqual([
    'step.completed',
  ]);
  await expectMarkedOnce(attemptId);
}

describe('a changed save that reuses the last save ID', () => {
  it.each([
    ['passed', RIGHT, false],
    ['not_passed', WRONG, false],
    ['waiting', RIGHT, true],
  ] as const)(
    'is closed after it waits for a Submit that ends as %s',
    async (state, answers, markingFails) => {
      const online = await beginSaved(answers);
      const { attemptId } = online;
      control.markingFails = markingFails;
      const race = await raceOnExpert(
        online,
        overHttp(online, (page) => page.submit(attemptId, 1)),
        overHttp(online, changedRepeat(online)),
      );
      expect(race.first.data).toMatchObject({ outcome: 'submitted', attempt: { state } });
      expect(race.second.error).toBeUndefined();
      expect(race.second.data?.outcome).toBe('closed');
      expect(withoutClock({ data: race.second.data?.attempt })).toEqual(
        withoutClock({ data: race.first.data?.attempt }),
      );
      expect(await readEverything()).toEqual(race.afterFirst);
    },
  );

  it('is closed with the same permanent state after every other ending', async () => {
    const ends = {
      no_result: async ({ attemptId, api }: Saved) => {
        await api.save(attemptId, 1, { first: null, second: null });
        await makeOverdue(attemptId);
        await reconcile(attemptId);
      },
      cancelled: ({ attemptId }: Saved) =>
        database.db.transaction((tx) => voidAssessmentAttempt(tx, attemptId)),
    };
    for (const [state, end] of Object.entries(ends)) {
      const online = await beginSaved();
      const { api, attemptId } = online;
      await end(online);
      const last = (await readAttempt(attemptId)).responses as { lastSaveId: string };
      const reply = await changesNothing(() => api.save(attemptId, 0, OTHER, last.lastSaveId));
      expect(reply.data).toMatchObject({ outcome: 'closed', attempt: { attemptId, state } });
    }
  });

  it.each([true, false])(
    'is refused before the cutoff, and closes once at or after it (saved answers: %s)',
    async (answered) => {
      for (const offset of [-1, 0, 1]) {
        const due = await beginDue(answered);
        const { api, attemptId, cutoff } = due;
        control.now = new Date(cutoff + offset);
        if (offset < 0) {
          const reused = await changesNothing(() => changedRepeat(due)(api));
          expect(reused.error?.data.reason).toBe('request_id_reused');
          expect(reused.data).toBeUndefined();
          continue;
        }
        const closed = await changedRepeat(due)(api);
        expect(closed.data).toMatchObject({
          outcome: 'closed',
          attempt: {
            state: answered ? 'passed' : 'no_result',
            endReason: 'time_limit',
            revision: 1,
            answers: answered ? RIGHT : {},
          },
        });
        if (answered) await expectMarkedOnce(attemptId);
        else expect(await readDecisions(attemptId)).toEqual([]);
        expect(await readJobs(attemptId)).toHaveLength(3);
        control.now = null;
        const again = await changesNothing(() => changedRepeat(due)(api));
        expect(withoutClock(again)).toEqual(withoutClock(closed));
        // The exact last save is still answered, with the same ending.
        const exact = await changesNothing(() =>
          api.save(attemptId, 0, answered ? RIGHT : {}, due.saveId),
        );
        expect(exact.data?.outcome).toBe('saved');
        expect(withoutClock({ data: exact.data?.attempt })).toEqual(
          withoutClock({ data: closed.data?.attempt }),
        );
      }
    },
  );

  it.each(['Submit', 'a result read', 'the cutoff job'] as const)(
    'closes an overdue attempt once against %s, in both orders',
    async (other) => {
      await raceDue('a changed repeat', other);
      await raceDue(other, 'a changed repeat');
    },
  );

  it.each(['Submit', 'a result read', 'the cutoff job'] as const)(
    'changes nothing before the cutoff against %s, in both orders',
    async (other) => {
      const otherCall = (open: Saved): DueRun =>
        other === 'Submit'
          ? overHttp(open, async (page) => (await page.submit(open.attemptId, 1)).data)
          : dueCalls[other](open);
      const expectSameAnswers = async ({ attemptId }: Saved) => {
        const { responses } = await readAttempt(attemptId);
        expect(responses).toMatchObject({ revision: 1, answers: RIGHT });
      };

      const repeatFirst = await beginSaved();
      const before = await readEverything();
      const [reused] = await lockRace(database, {
        first: overHttp(repeatFirst, changedRepeat(repeatFirst)),
        pauseAfter: userForNoKeyUpdate,
        userId: repeatFirst.step.expert.id,
        second: otherCall(repeatFirst),
        waitsOn: userForNoKeyUpdate,
      });
      expect(reused.error?.data.reason).toBe('request_id_reused');
      await expectSameAnswers(repeatFirst);
      if (other === 'Submit') await expectMarkedOnce(repeatFirst.attemptId);
      else expect((await readAttempt(repeatFirst.attemptId)).status).toBe('in_progress');
      if (other === 'a result read') expect(await readEverything()).toEqual(before);

      const repeatSecond = await beginSaved();
      const race = await raceOnExpert(
        repeatSecond,
        otherCall(repeatSecond),
        overHttp(repeatSecond, changedRepeat(repeatSecond)),
      );
      if (other === 'Submit') {
        expect(race.second.data).toMatchObject({
          outcome: 'closed',
          attempt: { state: 'passed', endReason: 'handed_in' },
        });
      } else {
        expect(race.second.error?.data.reason).toBe('request_id_reused');
      }
      expect(await readEverything()).toEqual(race.afterFirst);
      await expectSameAnswers(repeatSecond);
    },
  );

  it.each(lossNames)('closes and writes nothing when it waits for %s', async (name) => {
    for (const due of [true, false]) {
      const online = due ? await beginDue(true) : await beginSaved();
      const { attemptId, saveId, api } = online;
      const reply = await loseAccessFirst(online, name, overHttp(online, changedRepeat(online)));
      await changesNothing(async () => {
        const exact = await api.save(attemptId, 0, RIGHT, saveId);
        if (name === 'a closed account') {
          expect(reply.error?.data.reason).toBe('not_found');
          expect(exact.error?.data.reason).toBe('signed_out');
          return;
        }
        const ended = { state: 'access_ended', revision: 1, answers: RIGHT };
        expect(reply.data).toMatchObject({ outcome: 'access_ended', attempt: ended });
        expect(exact.data).toMatchObject({ outcome: 'saved', attempt: ended });
      });
    }
  });

  it('is ordered with erasure, and never writes for an erased expert', async () => {
    for (const when of ['before', 'after'] as const) {
      const due = await beginDue(true);
      const { attemptId, step, api } = due;
      const { result } = await raceErasure(
        database,
        when,
        step.expert.id,
        overHttp(due, changedRepeat(due)),
        { writerLock: userForNoKeyUpdate },
      );
      if (when === 'before') {
        expect(result.error?.data.reason).toBe('not_found');
        expect((await readAttempt(attemptId)).status).toBe('in_progress');
        expect(await readDecisions(attemptId)).toEqual([]);
      } else {
        expect(result.data).toMatchObject({ outcome: 'closed', attempt: closedAsDue });
        await expectMarkedOnce(attemptId);
      }
      expect((await readAttempt(attemptId)).responses).toEqual({});
      await changesNothing(async () => {
        expect((await changedRepeat(due)(api)).error?.data.reason).toBe('signed_out');
      });
    }
  });

  it('shows no ending if its close rolls back, and closes once when it is tried again', async () => {
    const due = await beginDue(true);
    const before = await readEverything();
    const { result, tries } = await withFailingDecisions(ALWAYS, () => changedRepeat(due)(due.api));
    expect(tries).toBe(1);
    expect(result.status).toBe(500);
    expect(result.data).toBeUndefined();
    expect(result.raw).not.toMatch(/private-decision-detail|passed|time_limit/);
    expect(await readEverything()).toEqual(before);
    expect((await changedRepeat(due)(due.api)).data).toMatchObject({
      outcome: 'closed',
      attempt: closedAsDue,
    });
    await expectMarkedOnce(due.attemptId);
  });
});

describe('reading a result', () => {
  it.each([true, false])(
    'changes nothing before the cutoff and closes once at or after it (saved answers: %s)',
    async (answered) => {
      for (const offset of [-1, 0, 1]) {
        const { api, attemptId, cutoff, step } = await beginDue(answered);
        control.now = new Date(cutoff + offset);
        if (offset < 0) {
          const open = await changesNothing(() => api.result(attemptId));
          expect(open.data).toMatchObject({ attempt: { state: 'open' }, passed: null });
          continue;
        }
        const closed = await api.result(attemptId);
        expect(closed.data).toMatchObject({
          attempt: {
            state: answered ? 'passed' : 'no_result',
            endReason: 'time_limit',
            revision: 1,
            answers: answered ? RIGHT : {},
          },
          passed: answered ? true : null,
        });
        expect(closed.raw).not.toMatch(/correct|points|"score"|finalScore|autoScore|grading/i);
        const { status, startedAt } = await readAttempt(attemptId);
        expect(status).toBe(answered ? 'graded' : 'expired');
        // It isn't restarted or extended, and no other attempt is made.
        expect(
          only(
            await database.db
              .select()
              .from(assessmentAttempts)
              .where(eq(assessmentAttempts.expertId, step.expert.id)),
          ),
        ).toMatchObject({ id: attemptId, startedAt, dueAt: new Date(cutoff - 5_000) });
        if (answered) await expectMarkedOnce(attemptId);
        else {
          expect(await readDecisions(attemptId)).toEqual([]);
          expect(await readEvents(attemptId)).toEqual(['assessment_attempt.started']);
          expect(await readJobs(attemptId)).toHaveLength(3);
        }

        control.now = null;
        await changesNothing(async () => {
          const repeats = await Promise.all(Array.from({ length: 5 }, () => api.result(attemptId)));
          for (const repeat of repeats) {
            expect(withoutClock(repeat)).toEqual(withoutClock(closed));
          }
        });
      }
    },
  );

  it('closes and marks once when eight reads are all waiting at the same time', async () => {
    const due = await beginDue(true);
    const blocker = createDb(database.url, { max: 1 });
    const readers = createDb(database.url, { max: 8 });
    let reading: Promise<Awaited<ReturnType<Api['result']>>[]> | undefined;
    try {
      await blocker.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, due.step.expert.id))
          .for('no key update');
        reading = withTestReplica(readers, due.browser, (replica) =>
          Promise.all(Array.from({ length: 8 }, () => quiz(replica).result(due.attemptId))),
        );
        void reading.catch(() => {});
        await vi.waitFor(
          async () => {
            const [row] = await database.db.execute<{ waiting: number }>(sql`
              SELECT count(*)::integer AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
                AND query ~* 'from "users" .* for no key update$'`);
            expect(row?.waiting).toBe(8);
          },
          { timeout: 5_000 },
        );
        expect((await readAttempt(due.attemptId)).status).toBe('in_progress');
      });
      const replies = (await reading) ?? [];
      expect(replies).toHaveLength(8);
      for (const { data } of replies) expect(data?.attempt).toMatchObject(closedAsDue);
      await expectMarkedOnce(due.attemptId);
    } finally {
      await Promise.allSettled([reading]);
      await Promise.all([blocker.$client.end(), readers.$client.end()]);
    }
  });

  type Racer = (online: Online) => (db: Db) => Promise<unknown>;
  const others = {
    save: (online: Online) =>
      overHttp(online, async (page) => (await page.save(online.attemptId, 1, WRONG)).data?.outcome),
    submit: (online: Online) =>
      overHttp(online, async (page) => (await page.submit(online.attemptId, 1)).data?.outcome),
    'another read': (online: Online) =>
      overHttp(online, async (page) => (await page.result(online.attemptId)).data?.attempt.state),
    'the cutoff job': (online: Online) => (db: Db) => reconcile(online.attemptId, db),
  } satisfies Record<string, Racer>;
  const racerFor = (name: keyof typeof others, online: Online): ReturnType<Racer> =>
    others[name](online);
  const names = Object.keys(others) as (keyof typeof others)[];

  it.each(names)('closes an overdue attempt once against %s, in both orders', async (name) => {
    const expected = { save: 'closed', submit: 'closed', 'another read': 'passed' };
    for (const readFirst of [true, false]) {
      const online = await beginDue(true);
      const { attemptId } = online;
      const read = overHttp(online, (page) => page.result(attemptId));
      const other = racerFor(name, online);
      let reply: Awaited<ReturnType<typeof read>>;
      let outcome: unknown;
      let afterFirst: Awaited<ReturnType<typeof readEverything>>;
      if (readFirst) {
        const race = await raceOnExpert(online, read, other);
        [reply, outcome, afterFirst] = [race.first, race.second, race.afterFirst];
      } else {
        const race = await raceOnExpert(online, other, read);
        [reply, outcome, afterFirst] = [race.second, race.first, race.afterFirst];
      }
      expect(reply.data).toMatchObject({
        attempt: { state: 'passed', endReason: 'time_limit', revision: 1, answers: RIGHT },
        passed: true,
      });
      if (name !== 'the cutoff job') expect(outcome).toBe(expected[name]);

      const now = await readEverything();
      if (name === 'the cutoff job' && readFirst) {
        // Only the job's own step, result, events and notification jobs may be new.
        const { attempts, delivery, receipts, decisions, limits } = now;
        expect({ attempts, delivery, receipts, decisions, limits }).toEqual({
          attempts: afterFirst.attempts,
          delivery: afterFirst.delivery,
          receipts: afterFirst.receipts,
          decisions: afterFirst.decisions,
          limits: afterFirst.limits,
        });
      } else {
        expect(now).toEqual(afterFirst);
      }
      await expectMarkedOnce(attemptId);
    }
  });

  it.each(['save', 'submit'] as const)(
    'never changes an attempt before its cutoff against %s, in both orders',
    async (name) => {
      for (const readFirst of [true, false]) {
        const online = await beginOnline();
        const { api, attemptId } = online;
        await api.save(attemptId, 0, RIGHT);
        const read = overHttp(online, (page) => page.result(attemptId));
        const other = racerFor(name, online);
        const done = name === 'save' ? 'saved' : 'submitted';
        if (readFirst) {
          const before = await readEverything();
          const race = await raceOnExpert(online, read, other);
          expect(race.afterFirst).toEqual(before);
          expect(race.first.data?.attempt).toMatchObject({ state: 'open', revision: 1 });
          expect(race.second).toBe(done);
        } else {
          const race = await raceOnExpert(online, other, read);
          expect(race.first).toBe(done);
          expect(race.second.data?.attempt).toMatchObject(
            name === 'save'
              ? { state: 'open', revision: 2, answers: WRONG }
              : { state: 'passed', endReason: 'handed_in', revision: 1 },
          );
          expect(await readEverything()).toEqual(race.afterFirst);
        }
      }
    },
  );

  it('refuses a wrong owner, role or site before it closes anything', async () => {
    const { attemptId, step } = await beginDue(true);
    const ops = await insertAccount(database.db, 'ops');
    const callers = [
      [await signIn(await insertAccount(database.db, 'expert')), 'expert', 'not_found'],
      [await signIn(ops, 'ops'), 'ops', 'wrong_role'],
      [await signIn(step.expert), 'ops', 'signed_out'],
      [new TestBrowser(target), 'expert', 'signed_out'],
    ] as const;
    await changesNothing(async () => {
      for (const [browser, site, reason] of callers) {
        const path = 'assessments.delivery.getResult';
        const reply = await browser.mutate(site, path, { attemptId });
        expect(reply.error?.data.reason).toBe(reason);
        expect(reply.data).toBeUndefined();
      }
    });
  });

  it('checks access again after its locks, and never closes an attempt that lost it', async () => {
    for (const name of lossNames) {
      const online = await beginDue(true);
      const reply = await loseAccessFirst(
        online,
        name,
        overHttp(online, (page) => page.result(online.attemptId)),
      );
      if (name === 'a closed account') {
        expect(reply.error?.data.reason).toBe('not_found');
        expect(reply.data).toBeUndefined();
      } else {
        expect([name, reply.data?.attempt.state, reply.data?.passed]).toEqual([
          name,
          'access_ended',
          null,
        ]);
      }

      // The worker still applies the cutoff.
      await reconcile(online.attemptId);
      expect((await readAttempt(online.attemptId)).status).not.toBe('in_progress');
    }
  });

  it('is ordered with erasure on the expert row, and changes nothing afterwards', async () => {
    for (const when of ['before', 'after'] as const) {
      const online = await beginDue(true);
      const { attemptId, step } = online;
      const { result } = await raceErasure(
        database,
        when,
        step.expert.id,
        overHttp(online, (page) => page.result(attemptId)),
        { writerLock: userForNoKeyUpdate },
      );
      if (when === 'before') {
        expect(result.error?.data.reason).toBe('not_found');
        expect(result.data).toBeUndefined();
        expect((await readAttempt(attemptId)).status).toBe('in_progress');
        expect(await readDecisions(attemptId)).toEqual([]);
      } else {
        expect(result.data?.attempt).toMatchObject({ state: 'passed', endReason: 'time_limit' });
        await expectMarkedOnce(attemptId);
      }
      expect((await readAttempt(attemptId)).responses).toEqual({});
      await changesNothing(async () => {
        expect((await online.api.result(attemptId)).error?.data.reason).toBe('signed_out');
        await reconcile(attemptId);
      });
    }
  });

  it('shows no ending if its close rolls back, and closes once when it is tried again', async () => {
    const failed = await beginDue(true);
    const before = await readEverything();
    const { result } = await withFailingDecisions(ALWAYS, () =>
      failed.api.result(failed.attemptId),
    );
    expect(result.status).toBe(500);
    expect(result.data).toBeUndefined();
    expect(result.raw).not.toMatch(/private-decision-detail|passed|time_limit/);
    expect(await readEverything()).toEqual(before);
    expect((await failed.api.result(failed.attemptId)).data?.attempt.state).toBe('passed');
    await expectMarkedOnce(failed.attemptId);

    const conflicted = await beginDue(true);
    const conflict = await withFailingDecisions({ sqlState: '40001', times: 1 }, () =>
      conflicted.api.result(conflicted.attemptId),
    );
    expect(conflict.tries).toBe(2);
    expect(conflict.result.data?.attempt).toMatchObject({ state: 'passed' });
    await expectMarkedOnce(conflicted.attemptId);
  });

  it('never changes an attempt that already ended for good', async () => {
    const ends = {
      passed: (o: Online) => o.api.submit(o.attemptId, 1),
      not_passed: async (o: Online) => {
        await o.api.save(o.attemptId, 1, WRONG);
        await o.api.submit(o.attemptId, 2);
      },
      waiting: async (o: Online) => {
        control.markingFails = true;
        await o.api.submit(o.attemptId, 1);
      },
      no_result: async (o: Online) => {
        await o.api.save(o.attemptId, 1, { first: null, second: null });
        await makeOverdue(o.attemptId);
        await reconcile(o.attemptId);
      },
      cancelled: (o: Online) =>
        database.db.transaction((tx) => voidAssessmentAttempt(tx, o.attemptId)),
    };
    for (const [state, end] of Object.entries(ends)) {
      control.markingFails = false;
      const online = await beginOnline();
      await online.api.save(online.attemptId, 0, RIGHT);
      await end(online);
      // Passing the old deadline can't close or mark it a second time.
      await makeOverdue(online.attemptId);
      await changesNothing(async () => {
        const first = await online.api.result(online.attemptId);
        expect(first.data?.attempt.state).toBe(state);
        const again = await online.api.result(online.attemptId);
        expect(withoutClock(again)).toEqual(withoutClock(first));
      });
    }
  });

  it('uses the cutoff that includes extra time that was already approved', async () => {
    const step = await makeStep();
    await database.db.insert(assessmentAdjustments).values({
      expertId: step.expert.id,
      assessmentId: step.assessmentId,
      status: 'approved',
      percent: 50,
      requestId: newId(),
      decisionRequestId: newId(),
      decisionHash: 'a'.repeat(64),
      decidedBy: step.ops.id,
      decidedAt: new Date(),
    });
    const { api, attemptId } = await begin(step);
    const { startedAt } = await readAttempt(attemptId);
    const cutoffWith = (seconds: number) => startedAt.getTime() + seconds * 1000 + 5_000;
    // The normal limit is 900 seconds. With 50% more, it's 1,350.
    for (const now of [cutoffWith(900), cutoffWith(1_350) - 1]) {
      control.now = new Date(now);
      const open = await changesNothing(() => api.result(attemptId));
      expect(open.data?.attempt.state).toBe('open');
    }
    control.now = new Date(cutoffWith(1_350));
    expect((await api.result(attemptId)).data?.attempt).toMatchObject({
      state: 'no_result',
      endReason: 'time_limit',
    });
  });
});

describe('locks, clocks and retries', () => {
  const pageCalls = [
    'a new save',
    'a changed repeat',
    'Submit',
    'a result read',
    'an attempt read',
  ] as const;

  /** Whether the database's own clock is before this attempt's saved cutoff. */
  async function isBeforeCutoff(db: Pick<Db, 'select'>, attemptId: string) {
    const [row] = await db
      .select({
        before: sql<boolean>`clock_timestamp() < ${assessmentAttempts.dueAt} + interval '5 seconds'`,
      })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    return row?.before;
  }

  it.each(pageCalls)(
    'reads the clock after the last lock, when the cutoff passes while %s waits',
    async (name) => {
      const online = await beginSaved();
      const { attemptId } = online;
      // Set before the race. Nothing changes the deadline after this.
      await setDue(attemptId, sql`clock_timestamp() - interval '2 seconds'`);
      const { dueAt } = await readAttempt(attemptId);
      const call: DueRun = dueCalls[name](online);
      const [, progress] = await lockRace(database, {
        first: (db) =>
          db.transaction((tx) =>
            tx
              .select({ id: assessmentAttemptDelivery.attemptId })
              .from(assessmentAttemptDelivery)
              .where(eq(assessmentAttemptDelivery.attemptId, attemptId))
              .for('no key update'),
          ),
        second: async (db) => {
          expect(await isBeforeCutoff(database.db, attemptId)).toBe(true);
          return call(db);
        },
        waitsOn: /select .* from "assessment_attempt_delivery" .* for no key update$/i,
        // This runs once the wait has been seen, and still holds the lock.
        inspectWhileBlocked: async (tx) => {
          expect(await isBeforeCutoff(tx, attemptId)).toBe(true);
          await vi.waitFor(async () => expect(await isBeforeCutoff(tx, attemptId)).toBe(false), {
            timeout: 5_000,
          });
        },
      });
      expect(progress).toMatchObject(closedAsDue);
      expect((await readAttempt(attemptId)).dueAt).toEqual(dueAt);
      await expectMarkedOnce(attemptId);
    },
  );

  it.each([
    ['an attempt read', 'a new save'],
    ['an attempt read', 'Submit'],
    ['an attempt read', 'a result read'],
    ['an attempt read', 'the cutoff job'],
    ['a result read', 'the cutoff job'],
    ['a new save', 'Submit'],
    ['recovery', 'a new save'],
    ['recovery', 'Submit'],
    ['recovery', 'a result read'],
    ['recovery', 'an attempt read'],
  ] as const)(
    'closes once, with the same step and result, for %s against %s in both orders',
    async (one, other) => {
      await raceDue(one, other);
      await raceDue(other, one);
    },
  );

  describe.each(lossNames)('a page call that takes its locks before %s', (loss) => {
    /** The call holds its attempt and every parent. The loss must be seen waiting for it. */
    async function loseAccessSecond<T>(online: Online, first: (db: Db) => Promise<T>) {
      const waitsOn = {
        'a closed application': /^update "applications"/i,
        'a waived step': /^update "application_steps"/i,
        'a locked step': /^update "application_steps"/i,
        'a blocked profile': userForUpdate,
        'a closed account': userForUpdate,
      }[loss];
      const { lose }: Loss = losses[loss];
      let afterFirst: Awaited<ReturnType<typeof readEverything>> | undefined;
      const [result] = await lockRace(database, {
        first,
        pauseAfter: attemptForNoKeyUpdate,
        inspectFirst: async (tx) => {
          afterFirst = await readEverything(tx);
        },
        second: (db) => db.transaction(async (tx) => void (await lose(tx, online.step))),
        waitsOn,
      });
      expect(afterFirst).toBeDefined();
      // Only the step's own status may differ, because of the loss itself.
      const now = await readEverything();
      expect({ ...now, steps: [] }).toEqual({ ...afterFirst, steps: [] });
      return result;
    }

    it.each(pageCalls)('closes an overdue attempt once for %s, for good', async (name) => {
      const due = await beginDue(true);
      const { api, attemptId } = due;
      const call: DueRun = dueCalls[name](due);
      expect(await loseAccessSecond(due, call)).toMatchObject(closedAsDue);
      await expectMarkedOnce(attemptId);
      const closed = await readAttempt(attemptId);
      await reconcile(attemptId);
      expect(await readAttempt(attemptId)).toEqual(closed);
      await changesNothing(async () => {
        const later = await api.get(attemptId);
        if (loss === 'a closed account') expect(later.error?.data.reason).toBe('signed_out');
        else expect(later.data?.progress).toMatchObject(closedAsDue);
      });
    });

    it('finishes before the cutoff, then refuses the next call', async () => {
      const calls = {
        saved:
          ({ attemptId }: Saved) =>
          async (page: Api) =>
            (await page.save(attemptId, 1, WRONG)).data?.outcome,
        submitted:
          ({ attemptId }: Saved) =>
          async (page: Api) =>
            (await page.submit(attemptId, 1)).data?.outcome,
        'open result':
          ({ attemptId }: Saved) =>
          async (page: Api) =>
            `${(await page.result(attemptId)).data?.attempt.state} result`,
        'open attempt':
          ({ attemptId }: Saved) =>
          async (page: Api) =>
            `${(await page.get(attemptId)).data?.progress.state} attempt`,
      };
      for (const [expected, call] of Object.entries(calls)) {
        const online = await beginSaved();
        const { api, attemptId } = online;
        const result = await loseAccessSecond(online, overHttp(online, call(online)));
        expect(result).toBe(expected);
        await changesNothing(async () => {
          const later = await api.save(attemptId, expected === 'saved' ? 2 : 1, OTHER);
          if (loss === 'a closed account') expect(later.error?.data.reason).toBe('signed_out');
          else {
            const outcome = expected === 'submitted' ? 'closed' : 'access_ended';
            expect([expected, later.data?.outcome]).toEqual([expected, outcome]);
          }
        });
      }
    });
  });

  describe.each(['Submit before the cutoff', 'an overdue result read'] as const)(
    'retries for %s',
    (name) => {
      async function begin() {
        const overdue = name === 'an overdue result read';
        const online = overdue ? await beginDue(true) : await beginSaved();
        const { api, attemptId } = online;
        const run = async () => {
          const reply = overdue ? await api.result(attemptId) : await api.submit(attemptId, 1);
          return { error: reply.error, raw: reply.raw, attempt: reply.data?.attempt };
        };
        const ending = { ...closedAsDue, endReason: overdue ? 'time_limit' : 'handed_in' };
        return { attemptId, run, ending };
      }

      it.each([
        { sqlState: '40P01', times: 1 },
        { sqlState: '40P01', times: 2 },
        { sqlState: '40001', times: 1 },
        { sqlState: '40001', times: 2 },
      ] as const)('succeeds once after $times $sqlState', async (failure) => {
        const { attemptId, run, ending } = await begin();
        const { result, tries } = await withFailingDecisions(failure, run);
        expect(tries).toBe(failure.times + 1);
        expect(result.attempt).toMatchObject(ending);
        await expectMarkedOnce(attemptId);
      });

      it.each([
        // A fourth try would succeed, so these show that there isn't one.
        { sqlState: '40P01', times: 3, tries: 3, reason: 'try_again' },
        { sqlState: '40001', times: 3, tries: 3, reason: 'try_again' },
        // A second try would succeed, so this shows that there isn't one.
        { sqlState: 'P0001', times: 1, tries: 1, reason: 'internal_error' },
      ] as const)(
        'stops after $tries for $sqlState, saves nothing, then works when asked again',
        async ({ tries, reason, ...failure }) => {
          const { attemptId, run, ending } = await begin();
          const before = await readEverything();
          const failed = await withFailingDecisions(failure, run);
          expect(failed.tries).toBe(tries);
          expect(failed.result.error?.data.reason).toBe(reason);
          expect(failed.result.attempt).toBeUndefined();
          expect(failed.result.raw).not.toMatch(
            /private-decision-detail|passed|time_limit|handed_in/,
          );
          expect(await readEverything()).toEqual(before);
          expect((await run()).attempt).toMatchObject(ending);
          await expectMarkedOnce(attemptId);
        },
      );
    },
  );

  it('never changes a saved access_ended ending, even after access comes back', async () => {
    await recoverEverything();
    const due = await beginDue(true);
    const { api, attemptId, saveId, step } = due;
    const setPool = (poolStatus: 'active' | 'blocked') =>
      database.db.transaction(async (tx) => {
        await lockOwner(tx, step);
        await tx
          .update(expertProfiles)
          .set({ poolStatus })
          .where(eq(expertProfiles.userId, step.expert.id));
      });
    await setPool('blocked');
    await reconcile(attemptId);
    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'expired',
      endReason: 'access_ended',
      passed: null,
    });
    await setPool('active');
    await changesNothing(async () => {
      const ended = { state: 'no_result', endReason: 'access_ended', revision: 1, answers: RIGHT };
      expect((await api.get(attemptId)).data?.progress).toMatchObject(ended);
      expect((await api.result(attemptId)).data).toMatchObject({ attempt: ended, passed: null });
      expect((await api.submit(attemptId, 1)).data).toMatchObject({
        outcome: 'closed',
        attempt: ended,
      });
      for (const [outcome, reply] of [
        ['closed', await api.save(attemptId, 1, WRONG)],
        ['closed', await changedRepeat(due)(api)],
        ['saved', await api.save(attemptId, 0, RIGHT, saveId)],
      ] as const) {
        expect(reply.data).toMatchObject({ outcome, attempt: ended });
      }
      expect((await api.getStart()).data?.state.status).not.toBe('resume');
      await reconcile(attemptId);
      await mark(attemptId, 1);
      await recover();
    });
  });

  it('refuses a real ops session on the expert site, and writes nothing', async () => {
    const { attemptId, step } = await beginDue(true);
    const ops = await signIn(await insertAccount(database.db, 'ops'), 'ops');
    const token = ops.cookies.get('aptura_session_ops');
    if (token === undefined) throw new Error('Expected an ops session');
    // Each site has its own cookie name outside production, so put it under the expert one.
    const browser = new TestBrowser(target);
    browser.cookies.set('aptura_session_expert', token);
    const stepTarget = { kind: 'application_step', applicationStepId: step.stepId };
    const calls = {
      getStart: { target: stepTarget },
      start: { target: stepTarget, requestId: newId() },
      getAttempt: { attemptId },
      getResult: { attemptId },
      submit: { attemptId, revision: 1 },
      saveAnswers: { attemptId, saveId: newId(), baseRevision: 1, changes: WRONG },
    };
    await changesNothing(async () => {
      const replies = [];
      for (const [path, input] of Object.entries(calls)) {
        replies.push(await browser.mutate('expert', `assessments.delivery.${path}`, input));
      }
      replies.push(await browser.query('expert', 'assessments.delivery.listMine', {}));
      for (const reply of replies) {
        expect(reply.error?.data.reason).toBe('wrong_site');
        expect(reply.data).toBeUndefined();
      }
    });
    // The same session still works on its own site, so it was a real one.
    const own = await ops.mutate('ops', 'assessments.delivery.getResult', { attemptId });
    expect(own.error?.data.reason).toBe('wrong_role');
  });
});

/*
 * The quiz pages rely on these when a Submit has no clear reply. A page can
 * only settle an older Submit by saving a newer revision first.
 */
describe('a Submit that arrives late', () => {
  // This changes access directly in the database. The app has no way to do it
  // yet, so these tests don't prove that a user can get access back.
  const setPool = ({ step }: Online, poolStatus: 'active' | 'blocked') =>
    database.db.transaction(async (tx) => {
      await lockOwner(tx, step);
      await tx
        .update(expertProfiles)
        .set({ poolStatus })
        .where(eq(expertProfiles.userId, step.expert.id));
    });

  /**
   * Holds a real Submit request, not its reply. The server has its headers but
   * not its whole body, so it can't have checked the session or the attempt.
   */
  async function holdSubmit(
    { browser, attemptId }: Online,
    revision: number,
    meanwhile: () => Promise<void>,
  ): Promise<{ status: number | undefined; data: SubmitResult | undefined }> {
    const { app, deps } = createTestApp(database.db);
    const url = new URL(await app.listen({ port: 0, host: '127.0.0.1' }));
    const body = JSON.stringify({ attemptId, revision });
    const received = new Promise<void>((resolve) => {
      app.server.once('request', () => resolve());
    });
    let answered = false;
    const held = request({
      host: url.hostname,
      port: url.port,
      method: 'POST',
      path: '/api/trpc/assessments.delivery.submit',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        origin: deps.env.EXPERT_APP_URL,
        'x-aptura-app': 'expert',
      },
    });
    const reply = new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
      held.once('error', reject);
      held.once('response', (response) => {
        answered = true;
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, text }));
      });
    });
    void reply.catch(() => {});
    try {
      held.write(body.slice(0, -1));
      await received;
      await meanwhile();
      expect(answered).toBe(false);
      held.end(body.slice(-1));
      const { status, text } = await reply;
      const parsed = JSON.parse(text) as { result?: { data: SubmitResult } };
      return { status, data: parsed.result?.data };
    } finally {
      held.destroy();
      await app.close();
    }
  }

  const readOpen = async ({ api, attemptId }: Online, revision: number) => {
    const { data } = await changesNothing(() => api.get(attemptId));
    expect(data?.progress).toMatchObject({ state: 'open', revision });
  };

  it('is refused as stale when an empty save finishes first', async () => {
    const online = await beginSaved();
    const { attemptId } = online;
    const before = await readEverything();
    const race = await raceOnExpert(
      online,
      overHttp(online, (page) => page.save(attemptId, 1, {})),
      overHttp(online, (page) => page.submit(attemptId, 1)),
    );
    expect(race.first.data).toMatchObject({
      outcome: 'saved',
      attempt: { state: 'open', revision: 2, answers: RIGHT },
    });
    expect(race.second.data).toMatchObject({
      outcome: 'stale',
      attempt: { state: 'open', revision: 2, answers: RIGHT },
    });
    expect(await readEverything()).toEqual(race.afterFirst);

    // The save changed only this attempt's saved answers, its save hash and the limits.
    const { attempts, delivery } = race.afterFirst;
    const others = { attempts: [], delivery: [], limits: [] };
    expect({ ...race.afterFirst, ...others }).toEqual({ ...before, ...others });
    const saved = only(attempts.filter(({ id }) => id === attemptId));
    const old = only(before.attempts.filter(({ id }) => id === attemptId));
    expect(attempts.filter(({ id }) => id !== attemptId)).toEqual(
      before.attempts.filter(({ id }) => id !== attemptId),
    );
    expect({ ...saved, responses: null, updatedAt: null }).toEqual({
      ...old,
      responses: null,
      updatedAt: null,
    });
    expect(saved.responses).toMatchObject({ revision: 2, answers: RIGHT });
    const savedHash = only(delivery.filter((row) => row.attemptId === attemptId));
    const oldHash = only(before.delivery.filter((row) => row.attemptId === attemptId));
    expect(delivery.filter((row) => row.attemptId !== attemptId)).toEqual(
      before.delivery.filter((row) => row.attemptId !== attemptId),
    );
    expect(savedHash.lastSaveHash).not.toBe(oldHash.lastSaveHash);
    expect({ ...savedHash, lastSaveHash: null, updatedAt: null }).toEqual({
      ...oldHash,
      lastSaveHash: null,
      updatedAt: null,
    });
  });

  it('closes an empty save that waited for it, and the save changes nothing', async () => {
    const online = await beginSaved();
    const { attemptId } = online;
    const race = await raceOnExpert(
      online,
      overHttp(online, (page) => page.submit(attemptId, 1)),
      overHttp(online, (page) => page.save(attemptId, 1, {})),
    );
    expect(race.first.data?.outcome).toBe('submitted');
    expect(race.second.data?.outcome).toBe('closed');
    expect(withoutClock({ data: race.second.data?.attempt })).toEqual(
      withoutClock({ data: race.first.data?.attempt }),
    );
    expect(race.second.data?.attempt).toMatchObject({
      state: 'passed',
      endReason: 'handed_in',
      revision: 1,
      answers: RIGHT,
    });
    expect(await readEverything()).toEqual(race.afterFirst);
    await expectMarkedOnce(attemptId);
  });

  it('shows its ending to an exact repeat of an empty save whose reply was lost', async () => {
    const { api, attemptId } = await beginSaved();
    const saveId = newId();
    // This reply is never used, as if it was lost.
    await api.save(attemptId, 1, {}, saveId);
    const submitted = await api.submit(attemptId, 2);
    expect(submitted.data).toMatchObject({ outcome: 'submitted', attempt: { revision: 2 } });

    const repeated = await changesNothing(() => api.save(attemptId, 1, {}, saveId));
    // `saved` doesn't mean it's still open. Its state and revision show that it ended.
    expect(repeated.data).toMatchObject({
      outcome: 'saved',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 2, answers: RIGHT },
    });
    expect(withoutClock({ data: repeated.data?.attempt })).toEqual(
      withoutClock({ data: submitted.data?.attempt }),
    );
    await expectMarkedOnce(attemptId);
  });

  it('can still hand in a revision that was read as open while it was held', async () => {
    const online = await beginSaved();
    const late = await holdSubmit(online, 1, () => readOpen(online, 1));
    expect(late.data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 1, answers: RIGHT },
    });
    await expectMarkedOnce(online.attemptId);
  });

  it('cannot hand in an older revision after a newer save', async () => {
    const online = await beginSaved();
    const { api, attemptId } = online;
    let before: Awaited<ReturnType<typeof readEverything>> | undefined;
    const late = await holdSubmit(online, 1, async () => {
      await readOpen(online, 1);
      expect((await api.save(attemptId, 1, WRONG)).data?.outcome).toBe('saved');
      await readOpen(online, 2);
      before = await readEverything();
    });
    expect(late.data).toMatchObject({
      outcome: 'stale',
      attempt: { state: 'open', revision: 2, answers: WRONG },
    });
    expect(before).toBeDefined();
    expect(await readEverything()).toEqual(before);
  });

  it.each(['handed_in', 'time_limit'] as const)(
    'never affects a new attempt when its own attempt ended as %s',
    async (endReason) => {
      const online = await beginSaved(WRONG);
      const { api, attemptId } = online;
      let newAttemptId = '';
      let before: Awaited<ReturnType<typeof readEverything>> | undefined;
      const late = await holdSubmit(online, 1, async () => {
        await readOpen(online, 1);
        if (endReason === 'handed_in') await api.submit(attemptId, 1);
        else {
          await makeOverdue(attemptId);
          await reconcile(attemptId);
        }
        newAttemptId = (await api.start()).data?.attemptId ?? '';
        expect(newAttemptId).not.toBe(attemptId);
        // The same revision as the late Submit, so only the attempt ID tells them apart.
        await api.save(newAttemptId, 0, RIGHT);
        before = await readEverything();
      });
      expect(late.data).toMatchObject({
        outcome: endReason === 'handed_in' ? 'submitted' : 'closed',
        attempt: { attemptId, state: 'not_passed', endReason, revision: 1, answers: WRONG },
      });
      expect(before).toBeDefined();
      expect(await readEverything()).toEqual(before);
      expect((await api.get(newAttemptId)).data?.progress).toMatchObject({
        state: 'open',
        revision: 1,
        answers: RIGHT,
      });
      await expectMarkedOnce(attemptId);
    },
  );

  it.each([1, 2])(
    'follows its revision after access is lost and comes back at revision %i',
    async (revision) => {
      const online = await beginSaved();
      const { api, attemptId } = online;
      let before: Awaited<ReturnType<typeof readEverything>> | undefined;
      const late = await holdSubmit(online, 1, async () => {
        await setPool(online, 'blocked');
        const ended = await changesNothing(() => api.get(attemptId));
        expect(ended.data?.progress).toMatchObject({ state: 'access_ended', revision: 1 });
        await setPool(online, 'active');
        await readOpen(online, 1);
        if (revision === 2) await api.save(attemptId, 1, {});
        await readOpen(online, revision);
        before = await readEverything();
      });
      if (revision === 1) {
        expect(late.data).toMatchObject({
          outcome: 'submitted',
          attempt: { state: 'passed', endReason: 'handed_in', revision: 1 },
        });
        await expectMarkedOnce(attemptId);
      } else {
        expect(late.data).toMatchObject({
          outcome: 'stale',
          attempt: { state: 'open', revision: 2, answers: RIGHT },
        });
        expect(before).toBeDefined();
        expect(await readEverything()).toEqual(before);
      }
    },
  );

  it('writes nothing if it arrives while access is blocked, then works after it returns', async () => {
    const online = await beginSaved();
    const { api, attemptId } = online;
    let before: Awaited<ReturnType<typeof readEverything>> | undefined;
    const late = await holdSubmit(online, 1, async () => {
      await readOpen(online, 1);
      await setPool(online, 'blocked');
      before = await readEverything();
    });
    expect(late.data).toMatchObject({
      outcome: 'access_ended',
      attempt: { state: 'access_ended', revision: 1, answers: RIGHT },
    });
    expect(before).toBeDefined();
    expect(await readEverything()).toEqual(before);

    await setPool(online, 'active');
    await readOpen(online, 1);
    expect((await api.submit(attemptId, 1)).data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 1, answers: RIGHT },
    });
    await expectMarkedOnce(attemptId);
  });

  it('writes nothing if sign-out finishes before its session check', async () => {
    const online = await beginSaved();
    const { attemptId, browser, step } = online;
    let afterSignOut: Awaited<ReturnType<typeof readEverything>> | undefined;
    const [signedOut, late] = await lockRace(database, {
      first: (db) => {
        // The real sign-out, with the sessions table locked first. The session
        // check only reads, so no row lock could make it wait.
        const locking = Object.create(db) as Db;
        locking.transaction = (work, config) =>
          db.transaction(async (tx) => {
            await tx.execute(sql`LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE`);
            return work(tx);
          }, config);
        return withTestReplica(locking, browser, (page) => page.mutate('expert', 'auth.signOut'));
      },
      inspectWhileBlocked: async (tx) => {
        afterSignOut = await readEverything(tx);
      },
      second: overHttp(online, (page) => page.submit(attemptId, 1)),
      waitsOn: /^select .* from "sessions"/i,
    });
    expect(signedOut.status).toBe(200);
    expect(late.error?.data.reason).toBe('signed_out');
    expect(late.data).toBeUndefined();
    expect(afterSignOut).toBeDefined();
    expect(await readEverything()).toEqual(afterSignOut);

    const api = quiz(await signIn(step.expert), step.stepId);
    expect((await api.get(attemptId)).data?.progress).toMatchObject({ state: 'open', revision: 1 });
    expect((await api.submit(attemptId, 1)).data?.outcome).toBe('submitted');
    await expectMarkedOnce(attemptId);
  });

  it('can finish once if sign-out finishes after its session check', async () => {
    const online = await beginSaved();
    const { attemptId, browser, step } = online;
    const [signedOut, late] = await lockRace(database, {
      // Sign-out pauses before it commits, and holds the expert's row.
      first: (db) => withTestReplica(db, browser, (page) => page.mutate('expert', 'auth.signOut')),
      // This wait comes after the session check, which read the session as live.
      second: overHttp(online, (page) => page.submit(attemptId, 1)),
      waitsOn: userForNoKeyUpdate,
    });
    expect(signedOut.status).toBe(200);
    expect(late.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    await changesNothing(async () => {
      expect((await online.api.submit(attemptId, 1)).error?.data.reason).toBe('signed_out');
    });

    const api = quiz(await signIn(step.expert), step.stepId);
    const again = await changesNothing(() => api.submit(attemptId, 1));
    expect(again.data?.outcome).toBe('submitted');
    expect(withoutClock(again)).toEqual(withoutClock(late));
    await expectMarkedOnce(attemptId);
  });

  it('hands in and marks once when the database saves it but its reply is lost', async () => {
    const online = await beginSaved();
    const { api, attemptId, browser } = online;
    const address = new URL(database.url);
    let connections = 0;
    let commits = 0;
    let lostBytes = 0;
    const sockets = new Set<Socket>();
    let dropFirst = () => {};
    // Keeps back replies only on the first connection, once it sends COMMIT. Any
    // later connection works normally, so a retry could reach the database.
    const proxy = createServer((client) => {
      connections += 1;
      const isFirst = connections === 1;
      let losesReplies = false;
      const upstream = connect(Number(address.port || 5432), address.hostname);
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
      }
      if (isFirst) {
        dropFirst = () => {
          client.destroy();
          upstream.destroy();
        };
      }
      client.on('data', (data: Buffer) => {
        if (/commit\0/i.test(data.toString('latin1'))) {
          commits += 1;
          losesReplies = isFirst;
        }
        upstream.write(data);
      });
      upstream.on('data', (data: Buffer) => {
        if (losesReplies) lostBytes += data.length;
        else client.write(data);
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const listening = proxy.address();
    if (listening === null || typeof listening === 'string') throw new Error('No proxy port');
    const proxied = new URL(address);
    proxied.hostname = '127.0.0.1';
    proxied.port = String(listening.port);
    const db = createDb(proxied.href, { max: 1 });
    const dropAll = () => {
      for (const socket of sockets) socket.destroy();
    };
    let before: Awaited<ReturnType<typeof readEverything>>;
    try {
      const reply = withTestReplica(db, browser, (page) => quiz(page).submit(attemptId, 1));
      void reply.catch(() => {});
      await vi.waitFor(
        async () => {
          // The database answered, and another connection can see the saved result.
          expect(lostBytes).toBeGreaterThan(0);
          expect((await readAttempt(attemptId)).status).toBe('graded');
        },
        { timeout: 5_000 },
      );
      before = await readEverything();
      dropFirst();
      const lost = await reply;
      // Check these first. A retry would use another connection, even if it saved nothing.
      expect({ connections, commits }).toEqual({ connections: 1, commits: 1 });
      expect(lost.status).toBe(503);
      expect(lost.error?.data.reason).toBe('database_unavailable');
      expect(lost.data).toBeUndefined();
      expect(lost.raw).not.toMatch(/passed|handed_in|optionIds/);
      // The same pool can connect again, so a retry wasn't blocked by the proxy.
      const [row] = await db.execute<{ works: number }>(sql`SELECT 1 AS works`);
      expect(row?.works).toBe(1);
      expect({ connections, commits }).toEqual({ connections: 2, commits: 1 });
    } finally {
      dropAll();
      await db.$client.end({ timeout: 1 });
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
    // Nothing changed after the lost reply, and the exact repeat adds nothing.
    expect(await readEverything()).toEqual(before);
    const repeated = await changesNothing(() => api.submit(attemptId, 1));
    expect(repeated.data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 1, answers: RIGHT },
    });
    await expectMarkedOnce(attemptId);
  });

  // The real route only withdraws drafts (`canWithdraw` in applications/submission.ts),
  // so it can't end an application during its quiz. It is refused in both orders.
  it('is ordered with the real application withdrawal, which refuses, both ways', async () => {
    const withdrawal =
      ({ browser, step }: Online) =>
      (db: Db) =>
        withTestReplica(db, browser, (page) =>
          page.mutate('expert', 'applications.withdraw', { applicationId: step.applicationId }),
        );
    const submitOf = (online: Online) =>
      overHttp(online, (page) => page.submit(online.attemptId, 1));
    const readRows = async (db: Pick<Db, 'select'> = database.db) => ({
      everything: await readEverything(db),
      applications: await db.select().from(applications).orderBy(applications.id),
    });
    // A refused withdrawal still uses its rate limit, which is saved before its own transaction.
    const withoutLimits = ({
      everything,
      applications: rows,
    }: Awaited<ReturnType<typeof readRows>>) => ({
      everything: { ...everything, limits: [] },
      applications: rows,
    });
    const expectRefused = (reply: Awaited<ReturnType<ReturnType<typeof withdrawal>>>) => {
      expect(reply.error?.data.reason).toBe('stale_state');
      expect(reply.data).toBeUndefined();
    };

    // Withdrawal locks the expert first and is refused. Submit waits for it, then works.
    const withdrawFirst = await beginSaved();
    const beforeWithdraw = await readRows();
    const [refusedFirst, submittedSecond] = await lockRace(database, {
      first: withdrawal(withdrawFirst),
      pauseAfter: userForUpdate,
      userId: withdrawFirst.step.expert.id,
      second: submitOf(withdrawFirst),
      waitsOn: userForNoKeyUpdate,
    });
    expectRefused(refusedFirst);
    expect(submittedSecond.data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 1, answers: RIGHT },
    });
    const isThis = ({ id }: { id: string }) => id === withdrawFirst.step.applicationId;
    expect((await readRows()).applications.filter(isThis)).toEqual(
      beforeWithdraw.applications.filter(isThis),
    );
    await expectMarkedOnce(withdrawFirst.attemptId);

    // Submit locks first and hands in. Withdrawal waits for it, then is refused and changes nothing.
    const submitFirst = await beginSaved();
    const { attemptId, api, step } = submitFirst;
    let afterSubmit: Awaited<ReturnType<typeof readRows>> | undefined;
    const [submitted, refusedLater] = await lockRace(database, {
      first: submitOf(submitFirst),
      pauseAfter: userForNoKeyUpdate,
      userId: step.expert.id,
      inspectFirst: async (tx) => {
        afterSubmit = await readRows(tx);
      },
      second: withdrawal(submitFirst),
      waitsOn: userForUpdate,
    });
    expect(submitted.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    expectRefused(refusedLater);
    if (afterSubmit === undefined) throw new Error('Submit was not inspected');
    expect(withoutLimits(await readRows())).toEqual(withoutLimits(afterSubmit));
    const again = await changesNothing(() => api.submit(attemptId, 1));
    expect(again.data?.outcome).toBe('submitted');
    expect(withoutClock(again)).toEqual(withoutClock(submitted));
    await expectMarkedOnce(attemptId);
  });
});

/*
 * The Late Submit races that were still unproved (docs/quiz-late-submit.md). The rule the pages
 * rely on: a Submit hands in only the revision it names, and any later save, even an empty one,
 * makes it stale. A save that is refused or never lands settles nothing.
 */
describe('Late Submit: saves that do or do not settle an earlier Submit', () => {
  const EMPTY: AnswerChanges = {};
  const setPool = ({ step }: Online, poolStatus: 'active' | 'blocked') =>
    database.db.transaction(async (tx) => {
      await lockOwner(tx, step);
      await tx
        .update(expertProfiles)
        .set({ poolStatus })
        .where(eq(expertProfiles.userId, step.expert.id));
    });

  it.each([
    ['two empty saves', EMPTY, EMPTY],
    ['an empty save, then an edited one', EMPTY, WRONG],
    ['an edited save, then an empty one', WRONG, EMPTY],
  ] as const)(
    'keeps one of two saves from the same revision (%s), and an old Submit is stale',
    async (_name, firstChanges, secondChanges) => {
      const online = await beginSaved();
      const { api, attemptId } = online;
      const race = await raceOnExpert(
        online,
        overHttp(online, (page) => page.save(attemptId, 1, firstChanges)),
        overHttp(online, (page) => page.save(attemptId, 1, secondChanges)),
      );
      const kept = { ...RIGHT, ...firstChanges };
      expect(race.first.data).toMatchObject({
        outcome: 'saved',
        attempt: { state: 'open', revision: 2, answers: kept },
      });
      // The second was based on revision 1, so it can't replace the first.
      expect(race.second.data).toMatchObject({
        outcome: 'stale',
        attempt: { state: 'open', revision: 2, answers: kept },
      });
      expect(await readEverything()).toEqual(race.afterFirst);

      const late = await changesNothing(() => api.submit(attemptId, 1));
      expect(late.data).toMatchObject({
        outcome: 'stale',
        attempt: { state: 'open', revision: 2 },
      });
      expect((await api.submit(attemptId, 2)).data).toMatchObject({
        outcome: 'submitted',
        attempt: { endReason: 'handed_in', revision: 2, answers: kept },
      });
      await expectMarkedOnce(attemptId);
    },
  );

  it('settles nothing with an empty save refused while access is blocked', async () => {
    const online = await beginSaved();
    const { api, attemptId } = online;
    await setPool(online, 'blocked');
    const refused = await changesNothing(() => api.save(attemptId, 1, EMPTY));
    expect(refused.data).toMatchObject({ outcome: 'access_ended', attempt: { revision: 1 } });
    await setPool(online, 'active');
    // The page saw a refusal, not a newer revision, so the earlier Submit can still land.
    expect((await api.submit(attemptId, 1)).data).toMatchObject({
      outcome: 'submitted',
      attempt: { state: 'passed', endReason: 'handed_in', revision: 1, answers: RIGHT },
    });
    await expectMarkedOnce(attemptId);
  });

  it('settles nothing with an empty save from a signed-out tab or another account', async () => {
    const online = await beginSaved();
    const { api, attemptId, browser, step } = online;
    const stranger = quiz(await signIn(await insertAccount(database.db, 'expert')), step.stepId);
    const other = await changesNothing(() => stranger.save(attemptId, 1, EMPTY));
    expect(other.data).toBeUndefined();
    expect(other.error).toBeDefined();

    expect((await browser.mutate('expert', 'auth.signOut')).status).toBe(200);
    const signedOut = await changesNothing(() => api.save(attemptId, 1, EMPTY));
    expect(signedOut.error?.data.reason).toBe('signed_out');

    const again = quiz(await signIn(step.expert), step.stepId);
    expect((await again.get(attemptId)).data?.progress).toMatchObject({
      state: 'open',
      revision: 1,
    });
    expect((await again.submit(attemptId, 1)).data?.outcome).toBe('submitted');
    await expectMarkedOnce(attemptId);
  });

  it('answers stale to a repeat of a real save after another device saved, but keeps its answers', async () => {
    const { api, attemptId } = await beginSaved();
    const saveId = newId();
    expect((await api.save(attemptId, 1, WRONG, saveId)).data?.attempt.revision).toBe(2);
    // Another device sends an empty save from the revision it saw.
    expect((await api.save(attemptId, 2, EMPTY)).data).toMatchObject({
      outcome: 'saved',
      attempt: { revision: 3, answers: WRONG },
    });
    const repeated = await changesNothing(() => api.save(attemptId, 1, WRONG, saveId));
    // `stale` here doesn't mean lost: the answers it sent are the saved ones.
    expect(repeated.data).toMatchObject({
      outcome: 'stale',
      attempt: { state: 'open', revision: 3, answers: WRONG },
    });
    const late = await changesNothing(() => api.submit(attemptId, 2));
    expect(late.data).toMatchObject({ outcome: 'stale', attempt: { revision: 3 } });
  });

  it('answers an exact repeat of an overdue save, and a fresh read then closes the attempt', async () => {
    const { api, attemptId } = await beginSaved();
    const saveId = newId();
    expect((await api.save(attemptId, 1, EMPTY, saveId)).data?.attempt.revision).toBe(2);
    await makeOverdue(attemptId);
    const repeated = await api.save(attemptId, 1, EMPTY, saveId);
    expect(repeated.data?.outcome).toBe('saved');
    // `saved` alone never proves the attempt is still open; the page must read it again.
    const read = await api.result(attemptId);
    expect(read.data).toBeDefined();
    expect((await api.get(attemptId)).data?.progress.state).not.toBe('open');
    const late = await changesNothing(() => api.submit(attemptId, 1));
    expect(late.data?.outcome).toBe('closed');
    await expectMarkedOnce(attemptId);
  });
});

describe('My assessments', () => {
  const list = (browser: TestBrowser, cursor?: string) =>
    browser.query<MyAssessments>(
      'expert',
      'assessments.delivery.listMine',
      cursor === undefined ? {} : { cursor },
    );

  it('shows an empty list, then only this expert’s quizzes and results', async () => {
    const nobody = await signIn(await insertAccount(database.db, 'expert'));
    expect((await list(nobody)).data).toEqual({ nextCursor: null, steps: [], attempts: [] });

    const { api, attemptId, step } = await beginWith(await makeStep());
    await api.save(attemptId, 0, RIGHT);
    await api.submit(attemptId, 1);
    await reconcile(attemptId);
    await withdraw(database.db, step.applicationId);
    const browser = await signIn(step.expert);
    const mine = await changesNothing(() => list(browser));
    expect(mine.data).toMatchObject({
      nextCursor: null,
      steps: [{ applicationStepId: step.stepId, stepState: 'passed' }],
      attempts: [{ attemptId, state: 'passed' }],
    });
    expect(mine.raw).not.toMatch(/score|correct|points/i);
    expect((await list(nobody)).data).toEqual({ nextCursor: null, steps: [], attempts: [] });
  });

  it('pages through rows with the same time once each, and refuses a wrong cursor', async () => {
    const { db } = database;
    const step = await makeStep({ rules: { maxAttempts: null } });
    const at = new Date(Date.now() - 60_000);
    const attemptIds = Array.from({ length: 53 }, () => newId());
    await db.insert(assessmentAttempts).values(
      attemptIds.map((id, index) => ({
        ...attemptValues(step, id),
        attemptNumber: index + 1,
        status: 'graded' as const,
        startedAt: at,
        submittedAt: at,
        gradedAt: at,
        finalScore: 0,
        passed: false,
      })),
    );
    const quizzes = Array.from({ length: 52 }, (_, index) => ({
      id: newId(),
      jobStepId: newId(),
      stepId: newId(),
      position: index + 2,
    }));
    await db.insert(assessments).values(
      quizzes.map(({ id }) => ({
        id,
        kind: 'quiz' as const,
        title: 'Another quiz',
        status: 'active' as const,
        createdBy: step.ops.id,
      })),
    );
    await db.insert(jobSteps).values(
      quizzes.map(({ id, jobStepId, position }) => ({
        id: jobStepId,
        jobId: step.jobId,
        position,
        kind: 'assessment' as const,
        assessmentId: id,
      })),
    );
    await db.insert(applicationSteps).values(
      quizzes.map(({ jobStepId, stepId }) => ({
        id: stepId,
        applicationId: step.applicationId,
        jobId: step.jobId,
        jobStepId,
      })),
    );

    const browser = await signIn(step.expert);
    const first = (await list(browser)).data;
    expect(first?.steps).toHaveLength(50);
    expect(first?.attempts).toHaveLength(50);
    const cursor = first?.nextCursor ?? '';
    const second = (await list(browser, cursor)).data;
    expect(second?.nextCursor).toBeNull();
    // Using the same cursor again gives the same page.
    expect((await list(browser, cursor)).data).toEqual(second);
    const seen = [...(first?.attempts ?? []), ...(second?.attempts ?? [])];
    expect(seen.map(({ attemptId }) => attemptId)).toEqual([...attemptIds].sort().reverse());
    const steps = [...(first?.steps ?? []), ...(second?.steps ?? [])];
    expect(steps.map(({ applicationStepId }) => applicationStepId)).toEqual(
      [step.stepId, ...quizzes.map(({ stepId }) => stepId)].sort().reverse(),
    );

    const stranger = await signIn(await insertAccount(db, 'expert'));
    const [body = '', signature = ''] = cursor.split('.');
    const forged = Buffer.from(JSON.stringify({ steps: step.stepId, attempts: null })).toString(
      'base64url',
    );
    for (const [who, wrong] of [
      [stranger, cursor],
      [browser, 'nonsense'],
      [browser, `${forged}.${signature}`],
      [browser, `${body}.`],
      [browser, `${cursor}.extra`],
    ] as const) {
      expect((await list(who, wrong)).error?.data.reason).toBe('invalid_cursor');
    }
  });
});

// Review comment (/assessments/:id/result): a toggle at quiz creation so live scoring does not
// appear and results wait for a manual review. The server must hold the result, not just the page.
describe('a quiz that holds results for review', () => {
  // Compliance C6: only a fail waits for a person. A pass is shared at once.
  it('shares a pass at once, with no review', async () => {
    const step = await makeStep({ rules: { holdResultsForReview: true } });
    const { api, attemptId } = await begin(step);
    await api.save(attemptId, 0, RIGHT);
    expect((await api.submit(attemptId, 1)).data?.attempt.state).toBe('passed');
    expect(await readAttempt(attemptId)).toMatchObject({ status: 'graded', passed: true });
    expect(await readDecisions(attemptId)).toMatchObject([{ source: 'answer_key', passed: true }]);
    // The expert sees their score against the pass mark once it is decided.
    expect((await api.result(attemptId)).data?.marks).toEqual({
      percent: 100,
      passMark: expect.any(Number),
    });
  });

  it('saves no pass or fail for a fail at hand-in, says so, and lets ops release it', async () => {
    const step = await makeStep({ rules: { holdResultsForReview: true } });
    const { api, attemptId } = await begin(step);
    await api.save(attemptId, 0, WRONG);
    const submitted = await api.submit(attemptId, 1);
    expect(submitted.data?.attempt.state).toBe('waiting');
    expect(submitted.raw).not.toMatch(/"passed":(true|false)|"state":"(not_)?passed"/);

    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'submitted',
      awaiting: 'ops',
      autoScore: 0,
      finalScore: null,
      passed: null,
    });
    expect(await readDecisions(attemptId)).toEqual([]);

    const result = (await api.result(attemptId)).data;
    expect(result).toMatchObject({
      attempt: { state: 'waiting' },
      passed: null,
      marks: null,
      next: 'ops',
      retryAt: null,
      heldForReview: true,
    });

    const ops = await insertAccount(database.db, 'ops');
    const opsBrowser = await signIn(ops, 'ops');
    const held = await opsBrowser.query<{
      items: { attemptId: string; suggestedPass: boolean }[];
      total: { count: number; exact: boolean };
    }>('ops', 'assessments.heldResults.list');
    expect(held.data?.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ attemptId, suggestedPass: false })]),
    );
    expect(held.data?.total).toEqual({ count: held.data?.items.length, exact: true });
    // How much they answered, for the ops queue.
    const mine = (held.data?.items as unknown as Record<string, unknown>[]).find(
      (row) => row['attemptId'] === attemptId,
    );
    expect(mine?.['questions']).toEqual(expect.any(Number));
    expect(mine?.['answered']).toEqual(mine?.['questions']);
    // Experts cannot release their own result.
    const release = {
      attemptId,
      requestId: newId(),
      passed: true,
      note: 'Checked answer 2 by hand.',
    };
    const refused = await (
      await signIn(step.expert)
    ).mutate('expert', 'assessments.heldResults.release', release);
    expect(refused.error).toBeDefined();

    const released = await opsBrowser.mutate('ops', 'assessments.heldResults.release', release);
    expect(released.error).toBeUndefined();
    expect(released.data).toEqual({ attemptId, passed: true });
    // The same request again is safe; a different one is refused.
    expect(
      (await opsBrowser.mutate('ops', 'assessments.heldResults.release', release)).data,
    ).toEqual({ attemptId, passed: true });
    const again = await opsBrowser.mutate('ops', 'assessments.heldResults.release', {
      ...release,
      requestId: newId(),
    });
    expect(again.error?.data.reason).toBe('already_released');

    expect(await readAttempt(attemptId)).toMatchObject({
      status: 'graded',
      finalScore: 0,
      passed: true,
      reviewedBy: ops.id,
    });
    expect(await readDecisions(attemptId)).toMatchObject([
      {
        source: 'review',
        passed: true,
        decidedBy: ops.id,
        internalNote: 'Checked answer 2 by hand.',
      },
    ]);
    expect((await api.result(attemptId)).data).toMatchObject({
      attempt: { state: 'passed' },
      passed: true,
    });
  });

  // Compliance C63: a fail is the decision that closes an application, so it needs a reason.
  it('refuses to release a fail without a note of at least 10 characters', async () => {
    const step = await makeStep({ rules: { holdResultsForReview: true } });
    const { api, attemptId } = await begin(step);
    await api.save(attemptId, 0, WRONG);
    await api.submit(attemptId, 1);
    const opsBrowser = await signIn(await insertAccount(database.db, 'ops'), 'ops');
    for (const note of [undefined, '', 'too short']) {
      const refused = await opsBrowser.mutate('ops', 'assessments.heldResults.release', {
        attemptId,
        requestId: newId(),
        passed: false,
        ...(note === undefined ? {} : { note }),
      });
      expect(refused.error?.data.reason).toBe('note_required');
    }
    expect(await readDecisions(attemptId)).toEqual([]);
    const released = await opsBrowser.mutate('ops', 'assessments.heldResults.release', {
      attemptId,
      requestId: newId(),
      passed: false,
      note: 'Answers 1 and 2 are both wrong.',
    });
    expect(released.data).toEqual({ attemptId, passed: false });
    expect(await readDecisions(attemptId)).toMatchObject([
      { source: 'review', passed: false, internalNote: 'Answers 1 and 2 are both wrong.' },
    ]);
  });

  it('keeps live scoring for a quiz without the setting', async () => {
    const step = await makeStep();
    const { api, attemptId } = await begin(step);
    await api.save(attemptId, 0, WRONG);
    expect((await api.submit(attemptId, 1)).data?.attempt.state).toBe('not_passed');
    expect((await api.result(attemptId)).data?.heldForReview).toBe(false);
  });
});
