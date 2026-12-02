import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessments,
  assessmentVersions,
  events,
  expertProfiles,
  expertStepResults,
  files,
  getApplicationCv,
  jobListingDetails,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  newId,
  outboxMessages,
  projects,
  rateLimits,
  users,
  type ApplicationStatus,
  type ApplicationStepState,
  type Db,
} from '@aptura/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { findDatabaseError } from '../../core/errors/describe-error.js';
import { buildJobHandlers } from '../../job-handlers.js';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  withTestReplica,
  type TestApp,
} from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { lockRace, raceErasure, userForUpdate } from '../../testing/lock-race.js';
import { assessmentAccess } from './access.js';
import type { NextAction } from './apply-procedures.js';
import { startApplication, submitApplication, withdrawApplication } from './submission.js';

const database = useTestDatabase();
const userForNoKeyUpdate = /select .* from "users" .* for no key update$/i;
const projectForShare = /select .* from "projects" .* for share$/i;
const jobForShare = /select .* from "jobs" .* for share$/i;
const jobForUpdate = /select .* from "jobs" .* for (no key )?update$/i;
const projectForUpdate = /select .* from "projects" .* for no key update$/i;

let target: TestApp;
beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

function only<T>([row]: T[]): T {
  if (row === undefined) throw new Error('Expected a row');
  return row;
}

type QuizRules = Pick<
  typeof assessmentVersions.$inferInsert,
  'maxAttempts' | 'retakeCooldownHours' | 'resultValidDays'
>;
type Quiz = Awaited<ReturnType<typeof makeAssessment>>;

async function makeQuiz(opsId: string, rules: QuizRules = {}): Promise<Quiz> {
  const { db } = database;
  const quiz = await makeAssessment(db, opsId, { maxAttempts: null, publish: false });
  await db
    .update(assessmentVersions)
    .set({
      ...rules,
      // The real start route needs a quiz it can show.
      content: {
        questions: [{ id: 'q1', prompt: 'Choose one', options: ['One', 'Two'], answer: 1 }],
      },
      timeLimitSeconds: 600,
      publishedAt: new Date(),
    })
    .where(eq(assessmentVersions.id, quiz.version.id));
  await db
    .update(assessments)
    .set({ status: 'active' })
    .where(eq(assessments.id, quiz.assessment.id));
  return quiz;
}

/** A published job with one quiz for each set of rules, or the quiz given. */
async function makeListing(options: { rules?: readonly QuizRules[]; quiz?: Quiz } = {}) {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const project = await makeProject(db, ops.id);
  await db.update(projects).set({ status: 'active' }).where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, project.id);
  const quizzes: Quiz[] = options.quiz === undefined ? [] : [options.quiz];
  if (options.quiz === undefined) {
    for (const rules of options.rules ?? [{}]) quizzes.push(await makeQuiz(ops.id, rules));
  }
  await makeJobStep(db, job.id, 1, 'cv');
  await makeJobStep(db, job.id, 2, 'details');
  for (const [index, { assessment }] of quizzes.entries()) {
    await makeJobStep(db, job.id, 3 + index, 'assessment', assessment.id);
  }
  await makeJobStep(db, job.id, 3 + quizzes.length, 'identity');
  await db
    .update(jobs)
    .set({
      status: 'published',
      publishedAt: new Date(),
      rateMinMinor: 5000,
      rateCurrency: 'GBP',
      rateUnit: 'hour',
    })
    .where(eq(jobs.id, job.id));
  return { ops, project, job, quizzes };
}

async function addCv(expertId: string) {
  const id = newId();
  await database.db.insert(files).values({
    id,
    ownerUserId: expertId,
    kind: 'cv',
    storageKey: `test/${id}`,
    contentType: 'text/plain',
    sizeBytes: 8,
    uploadedAt: new Date(),
    checkedAt: new Date(),
  });
  return id;
}

const attach = (db: Db, expertId: string, fileId: string) =>
  target.deps.seams.cv.attachCv(db, { expertId, fileId });

async function signIn(role: 'expert' | 'ops' = 'expert') {
  const user = await insertAccount(database.db, role);
  const browser = new TestBrowser(target);
  expect((await browser.signIn(role, user.email)).status).toBe(200);
  return { id: user.id, browser };
}

async function completeProfile(expertId: string) {
  const fileId = await addCv(expertId);
  expect(await attach(database.db, expertId, fileId)).toMatchObject({ status: 'attached' });
  await database.db
    .update(expertProfiles)
    .set({
      legalName: 'Ada Lovelace',
      phone: '+44 20 7946 0958',
      countryCode: 'GB',
      timezone: 'Europe/London',
      weeklyHoursAvailable: 10,
      detailsCompletedAt: new Date(),
    })
    .where(eq(expertProfiles.userId, expertId));
  return fileId;
}

/** The details from `completeProfile`, as the page shows and sends them. */
const shownDetails = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: null,
  weeklyHoursAvailable: 10,
  hourlyRate: null,
};

const deps = (db: Db) => ({ db, env: target.deps.env });

/** An expert with a draft that is ready to submit. */
async function makeDraft(...rules: QuizRules[]) {
  const listing = await makeListing(rules.length === 0 ? {} : { rules });
  const expert = await signIn();
  const fileId = await completeProfile(expert.id);
  const { applicationId } = await startApplication(deps(database.db), expert.id, {
    jobId: listing.job.id,
  });
  const submit = (db: Db = database.db, revision = 1) =>
    submitApplication(deps(db), expert.id, {
      applicationId,
      revision,
      cvFileId: fileId,
      details: shownDetails,
    });
  return { ...listing, expert, fileId, applicationId, submit };
}

async function snapshot(expertId: string) {
  const { db } = database;
  return {
    applications: await db.select().from(applications).where(eq(applications.expertId, expertId)),
    steps: await db
      .select({ step: applicationSteps })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .where(eq(applications.expertId, expertId))
      .orderBy(asc(applicationSteps.id)),
    events: await db
      .select()
      .from(events)
      .where(eq(events.expertId, expertId))
      .orderBy(asc(events.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  };
}

async function applicationEvents(applicationId: string) {
  const rows = await database.db
    .select({ type: events.type, payload: events.payload, actor: events.actorUserId })
    .from(events)
    .where(eq(events.subjectId, applicationId));
  return Object.fromEntries(rows.map((row) => [row.type, row]));
}

async function readStates(applicationId: string) {
  const rows = await database.db
    .select({ status: applicationSteps.status })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(eq(applicationSteps.applicationId, applicationId))
    .orderBy(asc(jobSteps.position));
  return rows.map(({ status }) => status);
}

/** One of the application's quiz steps, in order. The first unless you say which. */
async function quizStep(applicationId: string, index = 0) {
  const steps = await database.db
    .select({ id: applicationSteps.id })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(and(eq(applicationSteps.applicationId, applicationId), eq(jobSteps.kind, 'assessment')))
    .orderBy(asc(jobSteps.position));
  return only(steps.slice(index)).id;
}

async function addAttempt(
  draft: { expert: { id: string }; applicationId: string; quizzes: readonly Quiz[] },
  status: 'in_progress' | 'submitted' | 'graded',
  options: {
    passed?: boolean;
    at?: Date;
    quiz?: number;
    attemptNumber?: number;
    awaiting?: 'system' | 'ops';
  } = {},
) {
  const {
    passed = true,
    // The database's clock can be a little behind this one.
    at = new Date(Date.now() - 1000),
    quiz: index = 0,
    attemptNumber = 1,
    awaiting,
  } = options;
  const { assessment, version } = only(draft.quizzes.slice(index));
  const id = newId();
  await database.db.insert(assessmentAttempts).values({
    id,
    expertId: draft.expert.id,
    assessmentId: assessment.id,
    assessmentVersionId: version.id,
    applicationStepId: await quizStep(draft.applicationId, index),
    applicationId: draft.applicationId,
    attemptNumber,
    status,
    awaiting,
    startedAt: at,
    submittedAt: status === 'in_progress' ? null : at,
    ...(status === 'graded' ? { gradedAt: at, finalScore: passed ? 90 : 10, passed } : {}),
  });
  return id;
}

interface View {
  status: ApplicationStatus;
  steps: { kind: string; state: ApplicationStepState; carriedOver: boolean }[];
  next: NextAction;
  quizAvailable: boolean;
  submittedCv: string | null;
  declineReason: string | null;
  canWithdraw: boolean;
}
const read = (who: { browser: TestBrowser }, applicationId: string) =>
  who.browser.query<View>('expert', 'applications.get', { applicationId });

describe('access', () => {
  it('refuses signed-out callers, ops and other experts', async () => {
    const draft = await makeDraft();
    const stepId = await quizStep(draft.applicationId);
    const input = { applicationId: draft.applicationId };
    const signedOut = new TestBrowser(target);
    const ops = await signIn('ops');
    const other = await signIn();
    const before = await snapshot(draft.expert.id);
    const calls = [
      ['query', 'applications.get', input],
      ['query', 'applications.stepLink', { applicationStepId: stepId }],
      [
        'mutate',
        'applications.submit',
        { ...input, revision: 1, cvFileId: draft.fileId, details: shownDetails },
      ],
      ['mutate', 'applications.withdraw', input],
    ] as const;
    for (const [method, path, body] of calls) {
      expect((await signedOut[method]('expert', path, body)).error?.data.reason).toBe('signed_out');
      expect((await ops.browser[method]('ops', path, body)).error?.data.reason).toBe('wrong_role');
      expect((await other.browser[method]('expert', path, body)).error?.data.reason).toBe(
        'not_found',
      );
    }
    expect((await ops.browser.query('ops', 'applications.mine', {})).error?.data.reason).toBe(
      'wrong_role',
    );
    expect(
      (await other.browser.query<{ applications: unknown[] }>('expert', 'applications.mine', {}))
        .data?.applications,
    ).toEqual([]);
    expect(await snapshot(draft.expert.id)).toEqual(before);
  });

  it('refuses unknown fields', async () => {
    const expert = await signIn();
    const result = await expert.browser.mutate('expert', 'applications.start', {
      jobId: newId(),
      expertId: newId(),
    });
    expect(result.error?.data.reason).toBe('invalid_input');
  });
});

describe('start', () => {
  it('creates one draft with its steps, and returns it again', async () => {
    const { job } = await makeListing();
    const expert = await signIn();
    const start = () =>
      expert.browser.mutate<{ applicationId: string }>('expert', 'applications.start', {
        jobId: job.id,
      });
    const id = (await start()).data?.applicationId ?? '';
    expect(await readStates(id)).toEqual(['available', 'locked', 'locked', 'locked']);
    const before = await snapshot(expert.id);
    expect(before.events.filter(({ type }) => type !== 'user.signed_in')).toMatchObject([
      { type: 'application.created', payload: { jobId: job.id, carriedSteps: 0 } },
    ]);
    expect((await start()).data).toEqual({ applicationId: id });
    expect(await snapshot(expert.id)).toEqual(before);
    expect((await read(expert, id)).data?.next).toMatchObject({ code: 'add_cv' });
    // The saved steps are now older than the profile.
    await completeProfile(expert.id);
    expect((await read(expert, id)).data).toMatchObject({
      next: { owner: 'expert', code: 'submit' },
      steps: [{ state: 'passed', carriedOver: false }, { state: 'passed' }, {}, {}],
      submittedCv: null,
    });
  });

  it('counts the steps the profile already covers', async () => {
    const draft = await makeDraft();
    expect((await applicationEvents(draft.applicationId))['application.created']?.payload).toEqual({
      jobId: draft.job.id,
      carriedSteps: 2,
    });
    expect((await read(draft.expert, draft.applicationId)).data?.steps[0]).toMatchObject({
      state: 'passed',
      carriedOver: true,
    });
  });

  it.each([
    ['draft', 'active', 'not_found'],
    ['closed', 'active', 'job_closed'],
    ['published', 'paused', 'job_paused'],
    ['published', 'completed', 'job_closed'],
    ['published', 'archived', 'job_closed'],
  ] as const)('refuses a %s job on a project that is %s', async (status, project, reason) => {
    const listing = await makeListing();
    const expert = await signIn();
    await database.db
      .update(jobs)
      .set({ status, closedAt: status === 'closed' ? new Date() : null })
      .where(eq(jobs.id, listing.job.id));
    await database.db
      .update(projects)
      .set({ status: project })
      .where(eq(projects.id, listing.project.id));
    const result = await expert.browser.mutate('expert', 'applications.start', {
      jobId: listing.job.id,
    });
    expect(result.error?.data.reason).toBe(reason);
    expect((await snapshot(expert.id)).applications).toEqual([]);
  });

  it.each([
    [
      'blocked',
      (id: string) =>
        database.db
          .update(expertProfiles)
          .set({ poolStatus: 'blocked' })
          .where(eq(expertProfiles.userId, id)),
    ],
    [
      'suspended',
      (id: string) =>
        database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, id)),
    ],
  ])('refuses a %s expert and changes nothing', async (_name, change) => {
    const { job } = await makeListing();
    const expert = await signIn();
    await change(expert.id);
    const before = await snapshot(expert.id);
    await expect(
      startApplication(deps(database.db), expert.id, { jobId: job.id }),
    ).rejects.toMatchObject({ reason: 'account_blocked' });
    expect(await snapshot(expert.id)).toEqual(before);
  });
});

describe('submit', () => {
  it('saves the exact CV and revision once, and opens the quiz', async () => {
    const draft = await makeDraft();
    await database.db.insert(jobListingDetails).values({ jobId: draft.job.id, revision: 4 });
    const submit = () =>
      draft.expert.browser.mutate('expert', 'applications.submit', {
        applicationId: draft.applicationId,
        revision: 4,
        cvFileId: draft.fileId,
        details: shownDetails,
      });
    expect((await submit()).data).toEqual({
      applicationId: draft.applicationId,
      status: 'in_assessment',
    });
    expect(await readStates(draft.applicationId)).toEqual([
      'passed',
      'passed',
      'available',
      'locked',
    ]);
    const saved = await snapshot(draft.expert.id);
    expect(saved.applications).toMatchObject([
      { status: 'in_assessment', cvFileId: draft.fileId, submittedAt: expect.any(Date) as Date },
    ]);
    const recorded = await applicationEvents(draft.applicationId);
    expect(Object.keys(recorded).sort()).toEqual([
      'application.advanced',
      'application.created',
      'application.submitted',
    ]);
    expect(recorded['application.submitted']).toMatchObject({
      actor: draft.expert.id,
      payload: { jobId: draft.job.id, fileId: draft.fileId, revision: 4, oneClick: false },
    });

    expect((await submit()).error?.data.reason).toBe('already_applied');
    expect(await snapshot(draft.expert.id)).toEqual(saved);

    // A newer CV does not replace the submitted one.
    await attach(database.db, draft.expert.id, await addCv(draft.expert.id));
    expect(await getApplicationCv(database.db, draft.applicationId)).toMatchObject({
      state: 'available',
      fileId: draft.fileId,
    });
  });

  it.each<[string, (draft: Draft) => Promise<unknown>, string, number?]>([
    [
      'a closed job',
      ({ job }) =>
        database.db
          .update(jobs)
          .set({ status: 'closed', closedAt: new Date() })
          .where(eq(jobs.id, job.id)),
      'job_closed',
    ],
    [
      'a paused project',
      ({ project }) =>
        database.db.update(projects).set({ status: 'paused' }).where(eq(projects.id, project.id)),
      'job_paused',
    ],
    ...(['completed', 'archived'] as const).map(
      (status): [string, (draft: Draft) => Promise<unknown>, string] => [
        `a project that is ${status}`,
        ({ project }) =>
          database.db.update(projects).set({ status }).where(eq(projects.id, project.id)),
        'job_closed',
      ],
    ),
    ['another revision', () => Promise.resolve(), 'job_changed', 2],
    [
      'a missing CV',
      ({ expert }) =>
        database.db
          .update(expertProfiles)
          .set({ cvFileId: null })
          .where(eq(expertProfiles.userId, expert.id)),
      'steps_unfinished',
    ],
    [
      'unfinished details',
      ({ expert }) =>
        database.db
          .update(expertProfiles)
          .set({ phone: null })
          .where(eq(expertProfiles.userId, expert.id)),
      'steps_unfinished',
    ],
    [
      'a blocked expert',
      ({ expert }) =>
        database.db
          .update(expertProfiles)
          .set({ poolStatus: 'blocked' })
          .where(eq(expertProfiles.userId, expert.id)),
      'account_blocked',
    ],
    [
      'a suspended account',
      ({ expert }) =>
        database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, expert.id)),
      'account_blocked',
    ],
  ])('refuses %s and changes nothing', async (_name, change, reason, revision = 1) => {
    const draft = await makeDraft();
    await change(draft);
    const before = await snapshot(draft.expert.id);
    await expect(draft.submit(database.db, revision)).rejects.toMatchObject({ reason });
    expect(await snapshot(draft.expert.id)).toEqual(before);
  });

  it('lets a paused expert apply', async () => {
    const draft = await makeDraft();
    await database.db
      .update(expertProfiles)
      .set({ poolStatus: 'paused' })
      .where(eq(expertProfiles.userId, draft.expert.id));
    expect(await draft.submit()).toMatchObject({ status: 'in_assessment' });
  });
});
type Draft = Awaited<ReturnType<typeof makeDraft>>;

describe('a failure part-way through', () => {
  // Before the event is written, the status has already changed. Afterwards, both have.
  it.each(
    (['submitted', 'withdrawn'] as const).flatMap((status) =>
      (['before', 'after'] as const).map((when) => ({ status, when })),
    ),
  )('$when the $status event is written, saves nothing', async ({ status, when }) => {
    const draft = await makeDraft();
    const name = `fail_${newId().replaceAll('-', '')}`;
    // It names the status it found, and only affects this application.
    await database.db.execute(
      sql.raw(`
        CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION USING ERRCODE = 'P7001', MESSAGE = 'test failure', CONSTRAINT =
            lower(TG_WHEN) || '_' ||
            (SELECT status FROM public.applications WHERE id = NEW.subject_id) || '_' ||
            (SELECT count(*) FROM public.events WHERE id = NEW.id);
        END; $$
      `),
    );
    await database.db.execute(
      sql.raw(`
        CREATE TRIGGER ${name} ${when.toUpperCase()} INSERT ON public.events FOR EACH ROW
        WHEN (NEW.subject_id = '${draft.applicationId}' AND NEW.type = 'application.${status}')
        EXECUTE FUNCTION public.${name}()
      `),
    );
    const before = await snapshot(draft.expert.id);
    const failure: unknown = await (
      status === 'submitted'
        ? draft.submit()
        : withdrawApplication(deps(database.db), draft.expert.id, {
            applicationId: draft.applicationId,
          })
    ).catch((error: unknown) => error);
    expect(findDatabaseError(failure)).toEqual({
      sqlState: 'P7001',
      constraint: `${when}_${status}_${when === 'before' ? 0 : 1}`,
    });
    expect(await snapshot(draft.expert.id)).toEqual(before);
  });
});

describe('withdraw', () => {
  const withdraw = (draft: Draft) =>
    draft.expert.browser.mutate('expert', 'applications.withdraw', {
      applicationId: draft.applicationId,
    });
  const setStatus = (draft: Draft, status: ApplicationStatus) =>
    database.db
      .update(applications)
      .set({ status, submittedAt: status === 'draft' ? null : new Date() })
      .where(eq(applications.id, draft.applicationId));

  it('works once from draft', async () => {
    const draft = await makeDraft();
    expect((await withdraw(draft)).data).toMatchObject({ status: 'withdrawn' });
    const recorded = await applicationEvents(draft.applicationId);
    expect(recorded['application.withdrawn']?.payload).toEqual({ from: 'draft', to: 'withdrawn' });
    const saved = await snapshot(draft.expert.id);
    expect((await withdraw(draft)).error?.data.reason).toBe('stale_state');
    expect(await snapshot(draft.expert.id)).toEqual(saved);
    await expect(
      startApplication(deps(database.db), draft.expert.id, { jobId: draft.job.id }),
    ).rejects.toMatchObject({ reason: 'already_applied' });
  });

  // The first demo only allows a draft to be withdrawn, so a late Withdraw can't undo a Submit.
  it.each([
    'submitted',
    'in_assessment',
    'passed',
    'offered',
    'onboarding',
    'ready',
    'staffed',
  ] as const)('is refused from %s', async (status) => {
    const draft = await makeDraft();
    await setStatus(draft, status);
    const before = await snapshot(draft.expert.id);
    expect((await withdraw(draft)).error?.data.reason).toBe('stale_state');
    expect(await snapshot(draft.expert.id)).toEqual(before);
    expect((await read(draft.expert, draft.applicationId)).data?.canWithdraw).toBe(false);
  });

  /** The same signed-in request, through a server that uses only this race's connection. */
  const withdrawOn = (db: Db, draft: Draft) =>
    withTestReplica(db, draft.expert.browser, (browser) =>
      browser.mutate('expert', 'applications.withdraw', { applicationId: draft.applicationId }),
    );
  /** Everything is as it was, except this application, one new event and its one job. */
  async function expectWithdrawn(draft: Draft, before: Awaited<ReturnType<typeof snapshot>>) {
    const after = await snapshot(draft.expert.id);
    const { withdrawnAt, statusChangedAt, updatedAt } = only(after.applications);
    expect(withdrawnAt).toBeInstanceOf(Date);
    expect(after.applications).toEqual([
      {
        ...only(before.applications),
        status: 'withdrawn',
        withdrawnAt,
        statusChangedAt,
        updatedAt,
      },
    ]);
    const known = new Set(before.events.map(({ id }) => id));
    const added = only(after.events.filter(({ id }) => !known.has(id)));
    expect(added).toEqual({
      id: added.id,
      occurredAt: added.occurredAt,
      actorUserId: draft.expert.id,
      actorRole: 'expert',
      type: 'application.withdrawn',
      subjectType: 'application',
      subjectId: draft.applicationId,
      expertId: draft.expert.id,
      payload: { from: 'draft', to: 'withdrawn' },
      requestId: added.requestId,
    });
    const queued = new Set(before.jobs.map(({ id }) => id));
    const job = only(after.jobs.filter(({ id }) => !queued.has(id)));
    expect(job).toMatchObject({
      jobName: 'notification.dispatch',
      payload: { eventId: added.id },
      requestId: added.requestId,
    });
    // This also checks that there is only one new event and one new job.
    expect(after).toEqual({
      ...before,
      applications: after.applications,
      events: [...before.events, added],
      jobs: [...before.jobs, job],
    });
  }

  // Nothing in the app suspends or deactivates an expert yet, so these update the user directly.
  describe.each(['suspended', 'deactivated'] as const)('while the account is %s', (status) => {
    const changeAccount = (draft: Draft) => (db: Db) =>
      db.transaction((tx) => tx.update(users).set({ status }).where(eq(users.id, draft.expert.id)));
    const readAccount = async (draft: Draft) =>
      only(
        await database.db
          .select({ status: users.status })
          .from(users)
          .where(eq(users.id, draft.expert.id)),
      ).status;

    it('saves nothing if the account change takes the lock first', async () => {
      const draft = await makeDraft();
      const before = await snapshot(draft.expert.id);
      const [, reply] = await lockRace(database, {
        first: changeAccount(draft),
        // It passes the session check, then waits for the user.
        second: (db) => withdrawOn(db, draft),
        waitsOn: userForUpdate,
      });
      expect(await readAccount(draft)).toBe(status);
      expect(await snapshot(draft.expert.id)).toEqual(before);
      expect(reply.status).toBe(403);
      expect(reply.error?.data.reason).toBe('account_blocked');

      const next = await withdraw(draft);
      expect(next.status).toBe(401);
      expect(next.error?.data.reason).toBe('signed_out');
      expect(await snapshot(draft.expert.id)).toEqual(before);
    });

    it('is valid if the withdrawal takes the lock first', async () => {
      const draft = await makeDraft();
      const before = await snapshot(draft.expert.id);
      const [reply] = await lockRace(database, {
        first: (db) => withdrawOn(db, draft),
        pauseAfter: userForUpdate,
        userId: draft.expert.id,
        second: changeAccount(draft),
        waitsOn: /^update "users" set/i,
      });
      expect(reply.status).toBe(200);
      expect(reply.data).toEqual({ applicationId: draft.applicationId, status: 'withdrawn' });
      expect(await readAccount(draft)).toBe(status);
      await expectWithdrawn(draft, before);
    });

    it('keeps the same answer for a repeat and for another expert’s application', async () => {
      const [draft, other] = [await makeDraft(), await makeDraft()];
      expect((await withdraw(draft)).status).toBe(200);
      await changeAccount(draft)(database.db);
      const before = [await snapshot(draft.expert.id), await snapshot(other.expert.id)];
      const answer = ({ applicationId }: Draft) =>
        withdrawApplication(deps(database.db), draft.expert.id, { applicationId });
      await expect(answer(draft)).rejects.toMatchObject({ reason: 'stale_state' });
      await expect(answer(other)).rejects.toMatchObject({ reason: 'not_found' });
      expect([await snapshot(draft.expert.id), await snapshot(other.expert.id)]).toEqual(before);
    });
  });

  // Withdrawing doesn't depend on the pool. A blocked expert still can't apply or submit.
  it.each(['paused', 'blocked'] as const)('still works for a %s expert', async (poolStatus) => {
    const draft = await makeDraft();
    await database.db
      .update(expertProfiles)
      .set({ poolStatus })
      .where(eq(expertProfiles.userId, draft.expert.id));
    const before = await snapshot(draft.expert.id);
    expect((await withdraw(draft)).data).toMatchObject({ status: 'withdrawn' });
    await expectWithdrawn(draft, before);
  });

  // This uses the database's own erasure. Public erasure still refuses.
  it.each(['before', 'after'] as const)('is safe when erasure runs %s it', async (when) => {
    const draft = await makeDraft();
    const { result } = await raceErasure(database, when, draft.expert.id, (db) =>
      withdrawOn(db, draft),
    );
    const recorded = await applicationEvents(draft.applicationId);
    const { status } = only((await snapshot(draft.expert.id)).applications);
    if (when === 'before') {
      // The erased account is also deactivated, but this reason still comes first.
      expect(result.error?.data.reason).toBe('expert_erased');
      expect(status).toBe('draft');
      expect(recorded['application.withdrawn']).toBeUndefined();
    } else {
      expect(result.data).toMatchObject({ status: 'withdrawn' });
      expect(status).toBe('withdrawn');
      expect(recorded['application.withdrawn']).toBeDefined();
    }
  });
});

describe('reading an application', () => {
  it('shows a reason only when ops declined, and never who decided', async () => {
    const draft = await makeDraft();
    await draft.submit();
    const decline = (decidedBy: string | null) =>
      database.db
        .update(applications)
        .set({
          status: 'declined',
          decidedAt: new Date(),
          decidedBy,
          declineReason: 'We need more clinical experience.',
        })
        .where(eq(applications.id, draft.applicationId));
    await decline(draft.ops.id);
    const result = await read(draft.expert, draft.applicationId);
    expect(result.data).toMatchObject({
      declineReason: 'We need more clinical experience.',
      submittedCv: 'available',
      next: { owner: 'none', code: 'declined' },
    });
    for (const secret of [draft.ops.id, draft.fileId, 'score', 'decidedBy']) {
      expect(result.raw).not.toContain(secret);
    }
    await decline(null);
    expect((await read(draft.expert, draft.applicationId)).data?.declineReason).toBeNull();
  });

  it('says a saved result is still being added, then what happens next', async () => {
    const draft = await makeDraft();
    await draft.submit();
    const next = async () => (await read(draft.expert, draft.applicationId)).data?.next.code;
    expect(await next()).toBe('take_test');
    // The result is newer than the step. Allow for the database's clock.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const attemptId = await addAttempt(draft, 'graded');
    expect(await next()).toBe('updating');
    await deliver(database.db, attemptId);
    expect(await next()).toBe('review');
  });

  it('pages through every application once', async () => {
    const expert = await signIn();
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const { job } = await makeListing();
      ids.push(
        (await startApplication(deps(database.db), expert.id, { jobId: job.id })).applicationId,
      );
    }
    const readPages = async () => {
      const seen: string[] = [];
      let cursor: unknown;
      do {
        const page = await expert.browser.query<{
          applications: { id: string }[];
          nextCursor: unknown;
        }>('expert', 'applications.mine', { limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...(page.data?.applications.map(({ id }) => id) ?? []));
        cursor = page.data?.nextCursor;
      } while (cursor);
      return seen;
    };
    // Only their microseconds differ, so a cursor with milliseconds would skip rows.
    // The highest ID is the oldest, so sorting by ID alone would fail.
    const byId = [...ids].sort();
    for (const [index, id] of byId.entries()) {
      await database.db.execute(
        sql`update applications set created_at = ${`2026-01-01T00:00:00.00010${9 - index}Z`}::timestamptz where id = ${id}`,
      );
    }
    expect(await readPages()).toEqual(byId);
    // With the same time, the highest ID comes first.
    await database.db.execute(
      sql`update applications set created_at = '2026-01-01T00:00:00.000100Z' where expert_id = ${expert.id}`,
    );
    expect(await readPages()).toEqual([...byId].reverse());
  });
});

describe('stepLink', () => {
  const link = async (draft: Draft, stepId?: string) =>
    draft.expert.browser.query<{ url: string }>('expert', 'applications.stepLink', {
      applicationStepId: stepId ?? (await quizStep(draft.applicationId)),
    });

  it('links to an open or failed test and writes nothing', async () => {
    const draft = await makeDraft();
    expect((await link(draft)).error?.data.reason).toBe('application_closed');
    await draft.submit();
    const stepId = await quizStep(draft.applicationId);
    const url = new RegExp(`/assessments/start/step/${stepId}$`);
    const before = await snapshot(draft.expert.id);
    expect((await link(draft)).data?.url).toMatch(url);
    expect(await snapshot(draft.expert.id)).toEqual(before);
    await deliver(database.db, await addAttempt(draft, 'graded', { passed: false }));
    expect((await link(draft)).data?.url).toMatch(url);
  });

  // The link uses the attempts, whether or not the job has saved the step yet.
  it.each([
    ['waiting', 'result_pending'],
    ['passed', 'step_done'],
    ['waived', 'step_done'],
  ] as const)('refuses a %s test, before and after its job', async (state, reason) => {
    const draft = await makeDraft();
    await draft.submit();
    if (state === 'waived') {
      await database.db
        .update(applicationSteps)
        .set({ status: 'waived' })
        .where(eq(applicationSteps.id, await quizStep(draft.applicationId)));
    }
    const attemptId =
      state === 'passed'
        ? await addAttempt(draft, 'graded')
        : await addAttempt(draft, 'submitted', { awaiting: 'system' });
    expect((await link(draft)).error?.data.reason).toBe(reason);
    await deliver(database.db, attemptId);
    expect((await link(draft)).error?.data.reason).toBe(reason);
  });

  it('refuses a test until the one before it is passed', async () => {
    const draft = await makeDraft({}, {});
    await draft.submit();
    const second = await quizStep(draft.applicationId, 1);
    expect((await link(draft, second)).error?.data.reason).toBe('step_locked');
    const attemptId = await addAttempt(draft, 'graded');
    // The first quiz is passed now, but the real start still refuses the second.
    expect((await link(draft, second)).error?.data.reason).toBe('step_locked');
    await deliver(database.db, attemptId);
    expect((await link(draft, second)).data?.url).toContain(second);
  });

  it('keeps an open attempt’s link, and refuses steps that are not tests', async () => {
    const draft = await makeDraft();
    await draft.submit();
    await addAttempt(draft, 'in_progress');
    await database.db
      .update(applicationSteps)
      .set({ status: 'locked' })
      .where(eq(applicationSteps.id, await quizStep(draft.applicationId)));
    expect((await link(draft)).status).toBe(200);
    const [cvStep] = await database.db
      .select({ id: applicationSteps.id })
      .from(applicationSteps)
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(and(eq(applicationSteps.applicationId, draft.applicationId), eq(jobSteps.kind, 'cv')));
    expect((await link(draft, cvStep?.id)).error?.data.reason).toBe('not_found');
  });

  // After the first pass expires, the expert needs the first quiz again.
  it.each([
    ['current', 1, undefined, 'second'],
    ['expired', 3, 'step_locked', 'first'],
  ] as const)(
    'checks the first quiz again before starting the second: %s pass',
    async (_name, daysAgo, reason, nextQuiz) => {
      const draft = await makeDraft({ resultValidDays: 2 }, {});
      await draft.submit();
      const at = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
      const passId = await addAttempt(draft, 'graded', { at });
      // What was saved while the pass was current.
      const [first, second] = [
        await quizStep(draft.applicationId),
        await quizStep(draft.applicationId, 1),
      ];
      const { assessment } = only(draft.quizzes.slice(0, 1));
      await database.db.insert(expertStepResults).values({
        expertId: draft.expert.id,
        assessmentId: assessment.id,
        kind: 'assessment',
        status: 'passed',
        score: 90,
        sourceAttemptId: passId,
        sourceApplicationId: draft.applicationId,
        decidedAt: at,
        expiresAt: new Date(at.getTime() + 2 * 24 * 60 * 60 * 1000),
      });
      await database.db
        .update(applicationSteps)
        .set({ status: 'passed', score: 90, resultAttemptId: passId })
        .where(eq(applicationSteps.id, first));
      await database.db
        .update(applicationSteps)
        .set({ status: 'available' })
        .where(eq(applicationSteps.id, second));
      expect((await link(draft, second)).error?.data.reason).toBe(reason);
      const shown = (await read(draft.expert, draft.applicationId)).data;
      expect(shown?.next).toMatchObject({
        code: 'take_test',
        stepId: nextQuiz === 'first' ? first : second,
      });
      expect(shown?.steps.slice(2, 4).map(({ state }) => state)).toEqual(
        nextQuiz === 'first' ? ['available', 'locked'] : ['passed', 'available'],
      );
      // The page and the link must agree about the quiz it offers.
      const offered = await link(draft, shown?.next.stepId ?? undefined);
      expect(offered.error?.data.reason).toBeUndefined();
      // An attempt that is already open can still be reached.
      await addAttempt(draft, 'in_progress', { quiz: 1 });
      expect((await link(draft, second)).data?.url).toContain(second);
    },
  );
});

/** The link on the application page, and the real start route behind it. */
const call = (expert: Pick<Draft['expert'], 'browser'>, applicationStepId: string) => ({
  link: () =>
    expert.browser.query<{ url: string }>('expert', 'applications.stepLink', {
      applicationStepId,
    }),
  /** Each call is a new request. */
  start: () =>
    expert.browser.mutate<{ attemptId: string | null; start: { state: unknown } }>(
      'expert',
      'assessments.delivery.start',
      { target: { kind: 'application_step', applicationStepId }, requestId: newId() },
    ),
});

describe('the next quiz', () => {
  /** The list and the details page must always agree. */
  async function readNext(expert: { browser: TestBrowser }, applicationId: string) {
    const one = (await read(expert, applicationId)).data;
    const list = await expert.browser.query<{ applications: (View & { id: string })[] }>(
      'expert',
      'applications.mine',
      {},
    );
    const listed = list.data?.applications.find(({ id }) => id === applicationId);
    const shown = { next: one?.next, quizAvailable: one?.quizAvailable };
    expect({ next: listed?.next, quizAvailable: listed?.quizAvailable }).toEqual(shown);
    return shown;
  }
  async function failQuiz(draft: Draft, at?: Date) {
    await draft.submit();
    await deliver(
      database.db,
      await addAttempt(draft, 'graded', { passed: false, ...(at === undefined ? {} : { at }) }),
    );
    return quizStep(draft.applicationId);
  }
  /** Another submitted application from the same expert. */
  async function applyAgain(draft: Draft, quiz?: Quiz) {
    const listing = await makeListing(quiz === undefined ? {} : { quiz });
    const { applicationId } = await startApplication(deps(database.db), draft.expert.id, {
      jobId: listing.job.id,
    });
    await submitApplication(deps(database.db), draft.expert.id, {
      applicationId,
      revision: 1,
      cvFileId: draft.fileId,
      details: shownDetails,
    });
    return { ...listing, expert: draft.expert, applicationId };
  }

  it('allows another try while some are left', async () => {
    const draft = await makeDraft({ maxAttempts: 2 });
    const stepId = await failQuiz(draft);
    expect(await readNext(draft.expert, draft.applicationId)).toEqual({
      next: { owner: 'expert', code: 'retry_test', stepId },
      quizAvailable: true,
    });
  });

  it('needs ops when no tries are left', async () => {
    const draft = await makeDraft({ maxAttempts: 1 });
    const stepId = await failQuiz(draft);
    expect((await readNext(draft.expert, draft.applicationId)).next).toEqual({
      owner: 'ops',
      code: 'more_tries',
      stepId,
    });
  });

  it('gives the exact time of the next try', async () => {
    const draft = await makeDraft({ maxAttempts: 2, retakeCooldownHours: 24 });
    const at = new Date(Date.now() - 1000);
    const stepId = await failQuiz(draft, at);
    expect((await readNext(draft.expert, draft.applicationId)).next).toEqual({
      owner: 'expert',
      code: 'wait_to_retry',
      stepId,
      retryAt: new Date(at.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    });
  });

  it('finds an older open attempt on the same step', async () => {
    const draft = await makeDraft();
    await draft.submit();
    await addAttempt(draft, 'in_progress');
    const newer = await addAttempt(draft, 'graded', { passed: false, attemptNumber: 2 });
    await deliver(database.db, newer);
    expect((await readNext(draft.expert, draft.applicationId)).next).toEqual({
      owner: 'expert',
      code: 'continue_test',
      stepId: await quizStep(draft.applicationId),
    });
  });

  it('points to another quiz that is open', async () => {
    const draft = await makeDraft();
    await draft.submit();
    const other = await applyAgain(draft);
    const attemptId = await addAttempt(draft, 'in_progress');
    expect((await readNext(draft.expert, other.applicationId)).next).toEqual({
      owner: 'expert',
      code: 'finish_other_test',
      stepId: await quizStep(other.applicationId),
      attemptId,
    });
    expect((await readNext(draft.expert, draft.applicationId)).next?.code).toBe('continue_test');
  });

  it.each([
    ['system', 'marking'],
    ['ops', 'mark_test'],
  ] as const)(
    'waits for the same quiz on another application: %s marks it',
    async (awaiting, code) => {
      const draft = await makeDraft();
      await draft.submit();
      const other = await applyAgain(draft, only(draft.quizzes));
      await addAttempt(draft, 'submitted', { awaiting });
      expect((await readNext(draft.expert, other.applicationId)).next).toEqual({
        owner: awaiting,
        code,
        stepId: await quizStep(other.applicationId),
      });
    },
  );

  it('lets the expert retake an expired quiz, from the page to its result', async () => {
    const draft = await makeDraft({ resultValidDays: 2 });
    await draft.submit();
    const { db } = database;
    const at = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const passId = await addAttempt(draft, 'graded', { at });
    const stepId = await quizStep(draft.applicationId);
    await db.insert(expertStepResults).values({
      expertId: draft.expert.id,
      assessmentId: only(draft.quizzes).assessment.id,
      kind: 'assessment',
      status: 'passed',
      score: 90,
      sourceAttemptId: passId,
      sourceApplicationId: draft.applicationId,
      decidedAt: at,
      expiresAt: new Date(at.getTime() + 2 * 24 * 60 * 60 * 1000),
    });
    await db
      .update(applicationSteps)
      .set({ status: 'passed', score: 90, resultAttemptId: passId, completedAt: at })
      .where(eq(applicationSteps.id, stepId));
    const next = async () => (await readNext(draft.expert, draft.applicationId)).next;
    const { link, start } = call(draft.expert, stepId);

    const saved = await snapshot(draft.expert.id);
    expect(await next()).toEqual({ owner: 'expert', code: 'take_test', stepId });
    expect((await link()).data?.url).toContain(stepId);
    expect(await snapshot(draft.expert.id)).toEqual(saved);

    const attemptId = (await start()).data?.attemptId ?? '';
    expect(attemptId).not.toBe('');
    expect(await next()).toEqual({ owner: 'expert', code: 'continue_test', stepId });
    await deliver(db, attemptId);
    expect(await next()).toEqual({ owner: 'expert', code: 'continue_test', stepId });

    // Each save raises the revision by one.
    for (const [path, input] of [
      [
        'saveAnswers',
        {
          attemptId,
          saveId: newId(),
          baseRevision: 0,
          changes: { q1: { type: 'choices', optionIds: ['o2'] } },
        },
      ],
      ['submit', { attemptId, revision: 1 }],
    ] as const) {
      const result = await draft.expert.browser.mutate(
        'expert',
        `assessments.delivery.${path}`,
        input,
      );
      expect(result.error).toBeUndefined();
    }
    expect(
      only(await db.select().from(assessmentAttempts).where(eq(assessmentAttempts.id, attemptId))),
    ).toMatchObject({ status: 'graded', passed: true });
    // The quiz is marked, but the shared result is still the old one.
    expect(await next()).toEqual({ owner: 'system', code: 'updating', stepId });
    await deliver(db, attemptId);
    expect(await next()).toEqual({ owner: 'ops', code: 'review', stepId: null });
    expect(
      only(await db.select().from(applicationSteps).where(eq(applicationSteps.id, stepId))),
    ).toMatchObject({ status: 'passed', resultAttemptId: attemptId, carriedOver: false });
    expect((await link()).error?.data.reason).toBe('step_done');
  });

  it('shows updating, not Take test, while the saved step is still locked', async () => {
    const draft = await makeDraft({}, {});
    await draft.submit();
    const second = await quizStep(draft.applicationId, 1);
    const attemptId = await addAttempt(draft, 'graded');
    await deliver(database.db, attemptId);
    // Lock the second step again, as if its job had not saved it yet.
    await database.db
      .update(applicationSteps)
      .set({ status: 'locked' })
      .where(eq(applicationSteps.id, second));
    expect((await readNext(draft.expert, draft.applicationId)).next).toEqual({
      owner: 'system',
      code: 'updating',
      stepId: second,
    });
    const { link, start } = call(draft.expert, second);
    expect((await link()).error?.data.reason).toBe('step_locked');
    expect((await start()).data).toMatchObject({
      start: { state: { status: 'blocked', reason: 'step_locked' } },
      attemptId: null,
    });
    await deliver(database.db, attemptId);
    expect((await readNext(draft.expert, draft.applicationId)).next).toEqual({
      owner: 'expert',
      code: 'take_test',
      stepId: second,
    });
    expect((await link()).data?.url).toContain(second);
  });

  it('needs ops, not an update, when a CV step that should be passed is not', async () => {
    const draft = await makeDraft();
    await draft.submit();
    const [cvStep] = await database.db
      .select({ id: applicationSteps.id })
      .from(applicationSteps)
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(and(eq(applicationSteps.applicationId, draft.applicationId), eq(jobSteps.kind, 'cv')));
    await database.db
      .update(applicationSteps)
      .set({ status: 'available', carriedOver: false, completedAt: null })
      .where(eq(applicationSteps.id, cvStep?.id ?? ''));
    // No job will fix this, so don't say that it is updating.
    expect((await readNext(draft.expert, draft.applicationId)).next).toMatchObject({
      owner: 'ops',
      code: 'review',
    });
  });

  it('needs ops when the quiz is no longer published', async () => {
    const draft = await makeDraft();
    await draft.submit();
    await database.db
      .update(assessments)
      .set({ status: 'archived' })
      .where(eq(assessments.id, only(draft.quizzes).assessment.id));
    expect((await readNext(draft.expert, draft.applicationId)).next).toMatchObject({
      owner: 'ops',
      code: 'review',
    });
  });

  it('says whether this quiz has a provider, whatever the environment', async () => {
    const draft = await makeDraft();
    expect((await readNext(draft.expert, draft.applicationId)).quizAvailable).toBe(false);
    await draft.submit();
    expect((await readNext(draft.expert, draft.applicationId)).quizAvailable).toBe(true);
    // Another kind of step having one does not count.
    const { stepRunners } = target.deps.seams;
    const others = new Map([...stepRunners].filter(([kind]) => kind !== 'assessment'));
    const otherStart = vi.fn(() => Promise.reject(new Error('The wrong runner was called')));
    others.set('identity', { kind: 'identity', start: otherStart });
    expect(others.size).toBeGreaterThan(0);
    target.deps.seams = { ...target.deps.seams, stepRunners: others };
    expect(await readNext(draft.expert, draft.applicationId)).toMatchObject({
      next: { code: 'take_test' },
      quizAvailable: false,
    });
    const result = await draft.expert.browser.query('expert', 'applications.stepLink', {
      applicationStepId: await quizStep(draft.applicationId),
    });
    expect(result.error?.data.reason).toBe('test_unavailable');
    expect(otherStart).not.toHaveBeenCalled();
  });
});

/** Nothing changes this in the app yet, so use the lock that every such change must take. */
const setPool = (db: Db, expertId: string, poolStatus: 'active' | 'paused' | 'blocked') =>
  db.transaction(async (tx) => {
    await lockExpertsForPersonalData(tx, [expertId]);
    await tx.update(expertProfiles).set({ poolStatus }).where(eq(expertProfiles.userId, expertId));
  });
async function readPool(expertId: string) {
  return only(
    await database.db
      .select({ pool: expertProfiles.poolStatus })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId)),
  ).pool;
}
const readAttempts = (expertId: string) =>
  database.db.select().from(assessmentAttempts).where(eq(assessmentAttempts.expertId, expertId));

describe('a paused or blocked expert', () => {
  it('can apply while paused, but can only start the quiz once active', async () => {
    const { job } = await makeListing();
    const expert = await signIn();
    const fileId = await completeProfile(expert.id);
    await setPool(database.db, expert.id, 'paused');
    const started = await expert.browser.mutate<{ applicationId: string }>(
      'expert',
      'applications.start',
      { jobId: job.id },
    );
    const applicationId = started.data?.applicationId ?? '';
    const submitted = await expert.browser.mutate('expert', 'applications.submit', {
      applicationId,
      revision: 1,
      cvFileId: fileId,
      details: shownDetails,
    });
    expect(submitted.data).toEqual({ applicationId, status: 'in_assessment' });
    expect((await snapshot(expert.id)).applications).toMatchObject([
      { status: 'in_assessment', cvFileId: fileId },
    ]);

    const stepId = await quizStep(applicationId);
    const quiz = call(expert, stepId);
    expect((await read(expert, applicationId)).data?.next).toEqual({
      owner: 'ops',
      code: 'account_on_hold',
      stepId,
    });
    const before = await snapshot(expert.id);
    expect((await quiz.link()).error?.data.reason).toBe('account_blocked');
    expect((await quiz.start()).data).toMatchObject({
      start: { state: { status: 'blocked', reason: 'account_blocked' } },
      attemptId: null,
    });
    expect(await snapshot(expert.id)).toEqual(before);
    expect(await readPool(expert.id)).toBe('paused');
    expect(await readAttempts(expert.id)).toEqual([]);

    await setPool(database.db, expert.id, 'active');
    expect((await read(expert, applicationId)).data?.next.code).toBe('take_test');
    expect((await quiz.link()).data?.url).toContain(stepId);
    const attemptId = (await quiz.start()).data?.attemptId;
    expect(attemptId).toEqual(expect.any(String));
    expect(await readAttempts(expert.id)).toMatchObject([
      { id: attemptId, status: 'in_progress', applicationStepId: stepId },
    ]);

    // The design lets a paused expert finish what they started.
    await setPool(database.db, expert.id, 'paused');
    expect((await read(expert, applicationId)).data?.next.code).toBe('continue_test');
    expect((await quiz.link()).data?.url).toContain(stepId);

    // A blocked expert cannot. Their saved answers stay readable, so the link still works.
    await setPool(database.db, expert.id, 'blocked');
    expect((await read(expert, applicationId)).data?.next).toEqual({
      owner: 'ops',
      code: 'account_on_hold',
      stepId,
    });
    expect((await quiz.link()).data?.url).toContain(stepId);
    expect(await readAttempts(expert.id)).toMatchObject([{ id: attemptId, status: 'in_progress' }]);
  });

  it('does not offer Continue, or blame tries or the account, when access ends another way', async () => {
    const { expert, applicationId, submit } = await makeDraft();
    await submit();
    const stepId = await quizStep(applicationId);
    expect((await call(expert, stepId).start()).data?.attemptId).toEqual(expect.any(String));
    const before = await readAttempts(expert.id);
    const access = vi
      .spyOn(assessmentAccess, 'assertCanContinue')
      .mockResolvedValue({ ok: false, reason: 'requirement_changed' });
    try {
      expect((await read(expert, applicationId)).data?.next).toEqual({
        owner: 'ops',
        code: 'review',
        stepId,
      });
      expect((await call(expert, stepId).link()).data?.url).toContain(stepId);
    } finally {
      access.mockRestore();
    }
    expect(await readAttempts(expert.id)).toEqual(before);
  });

  it('cannot start or submit an application while blocked', async () => {
    const draft = await makeDraft();
    const { job } = await makeListing();
    await setPool(database.db, draft.expert.id, 'blocked');
    const before = await snapshot(draft.expert.id);
    for (const [path, input] of [
      ['applications.start', { jobId: job.id }],
      [
        'applications.submit',
        {
          applicationId: draft.applicationId,
          revision: 1,
          cvFileId: draft.fileId,
          details: shownDetails,
        },
      ],
    ] as const) {
      const result = await draft.expert.browser.mutate('expert', path, input);
      expect(result.error?.data.reason).toBe('account_blocked');
    }
    expect(await snapshot(draft.expert.id)).toEqual(before);
    expect(await readPool(draft.expert.id)).toBe('blocked');
    expect(await readAttempts(draft.expert.id)).toEqual([]);
  });
});

async function deliver(db: Db, attemptId: string) {
  const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
  if (handle === undefined) throw new Error('Missing reconcile job');
  await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

/** The reason a call was refused, or what it returned. */
const outcome = <T>(call: Promise<T>): Promise<T | string> =>
  call.catch((error: unknown) => {
    if (error instanceof Error && 'reason' in error && typeof error.reason === 'string') {
      return error.reason;
    }
    throw error;
  });

describe('races', () => {
  it('two submits save one submission', async () => {
    const draft = await makeDraft();
    const [first, second] = await lockRace(database, {
      first: (db) => draft.submit(db),
      pauseAfter: userForUpdate,
      userId: draft.expert.id,
      second: (db) => outcome(draft.submit(db)),
      waitsOn: userForUpdate,
    });
    expect(first.status).toBe('in_assessment');
    expect(second).toBe('already_applied');
    const { events: saved } = await snapshot(draft.expert.id);
    expect(saved.filter(({ type }) => type === 'application.submitted')).toHaveLength(1);
  });

  // A saved attempt that has not been reconciled, from before the phase opened.
  it.each(['submit first', 'reconcile first'] as const)(
    'submit against the real reconcile handler, %s, waits on the user row',
    async (order) => {
      const draft = await makeDraft();
      const attemptId = await addAttempt(draft, 'graded');
      const submit = (db: Db) => draft.submit(db);
      const reconcile = (db: Db) => deliver(db, attemptId);
      if (order === 'submit first') {
        await lockRace(database, {
          first: submit,
          pauseAfter: userForUpdate,
          userId: draft.expert.id,
          second: reconcile,
          waitsOn: userForNoKeyUpdate,
        });
      } else {
        await lockRace(database, {
          first: reconcile,
          pauseAfter: userForNoKeyUpdate,
          userId: draft.expert.id,
          second: submit,
          waitsOn: userForUpdate,
        });
      }
      const [step] = await database.db
        .select()
        .from(applicationSteps)
        .where(eq(applicationSteps.id, await quizStep(draft.applicationId)));
      expect(step).toMatchObject({ status: 'passed', resultAttemptId: attemptId, score: 90 });
      expect((await snapshot(draft.expert.id)).applications).toMatchObject([
        { status: 'submitted', cvFileId: draft.fileId },
      ]);
    },
  );

  // Correcting a decided attempt takes no user lock, so a separate connection
  // can save it while the user row is held. Anything read before the wait is old.
  it.each(['submit', 'reconcile'] as const)(
    '%s reads results only after it gets the user row',
    async (waiting) => {
      const draft = await makeDraft();
      if (waiting === 'reconcile') await draft.submit();
      const attemptId = await addAttempt(draft, 'graded');
      let corrected: unknown;
      await lockRace<unknown, unknown>(database, {
        // This still allows the key share locks that writing an event takes.
        first: (db) =>
          db.transaction((tx) =>
            tx
              .select({ id: users.id })
              .from(users)
              .where(eq(users.id, draft.expert.id))
              .for('no key update'),
          ),
        second: (db) => (waiting === 'submit' ? draft.submit(db) : deliver(db, attemptId)),
        waitsOn: waiting === 'submit' ? userForUpdate : userForNoKeyUpdate,
        // Runs once the second is waiting, before the first commits.
        inspectWhileBlocked: async () => {
          corrected = await database.db
            .update(assessmentAttempts)
            .set({ passed: false, finalScore: 10 })
            .where(eq(assessmentAttempts.id, attemptId))
            .returning({ passed: assessmentAttempts.passed });
        },
      });
      expect(corrected).toEqual([{ passed: false }]);
      const [step] = await database.db
        .select()
        .from(applicationSteps)
        .where(eq(applicationSteps.id, await quizStep(draft.applicationId)));
      expect(step).toMatchObject({ status: 'failed', score: 10, resultAttemptId: attemptId });
      expect((await snapshot(draft.expert.id)).applications).toMatchObject([
        { status: 'in_assessment' },
      ]);
    },
  );

  it.each(['submit first', 'pause first'] as const)(
    'submit against pausing the account, %s',
    async (order) => {
      const draft = await makeDraft();
      const submit = (db: Db) => draft.submit(db);
      const pause = (db: Db) => setPool(db, draft.expert.id, 'paused');
      await lockRace<unknown, unknown>(database, {
        first: order === 'submit first' ? submit : pause,
        pauseAfter: userForUpdate,
        userId: draft.expert.id,
        second: order === 'submit first' ? pause : submit,
        waitsOn: userForUpdate,
      });
      expect((await snapshot(draft.expert.id)).applications).toMatchObject([
        { status: 'in_assessment', cvFileId: draft.fileId },
      ]);
      expect(await readStates(draft.applicationId)).toEqual([
        'passed',
        'passed',
        'available',
        'locked',
      ]);
      expect(await readPool(draft.expert.id)).toBe('paused');
      expect(await readAttempts(draft.expert.id)).toEqual([]);
      expect((await read(draft.expert, draft.applicationId)).data?.next.code).toBe(
        'account_on_hold',
      );
    },
  );

  it.each(['start first', 'pause first'] as const)(
    'a real quiz start against pausing the account, %s',
    async (order) => {
      const draft = await makeDraft();
      await draft.submit();
      const stepId = await quizStep(draft.applicationId);
      const pause = (db: Db) => setPool(db, draft.expert.id, 'paused');
      // The real route runs the quiz's start service on the racing connection.
      const start = (db: Db) =>
        withTestReplica(
          db,
          draft.expert.browser,
          async (browser) => (await call({ browser }, stepId).start()).data,
        );
      if (order === 'start first') {
        const [page] = await lockRace(database, {
          first: start,
          pauseAfter: userForNoKeyUpdate,
          userId: draft.expert.id,
          second: pause,
          waitsOn: userForUpdate,
        });
        expect(page?.attemptId).toEqual(expect.any(String));
        expect(await readAttempts(draft.expert.id)).toMatchObject([
          { id: page?.attemptId, status: 'in_progress', applicationStepId: stepId },
        ]);
      } else {
        const [, page] = await lockRace(database, {
          first: pause,
          pauseAfter: userForUpdate,
          userId: draft.expert.id,
          second: start,
          waitsOn: userForNoKeyUpdate,
        });
        expect(page).toMatchObject({
          start: { state: { status: 'blocked', reason: 'account_blocked' } },
          attemptId: null,
        });
        expect(await readAttempts(draft.expert.id)).toEqual([]);
      }
      expect(await readPool(draft.expert.id)).toBe('paused');
      expect((await read(draft.expert, draft.applicationId)).data?.next.code).toBe(
        order === 'start first' ? 'continue_test' : 'account_on_hold',
      );
    },
  );

  const edits = {
    amount: { rateMinMinor: 6000 },
    'unit only': { rateUnit: 'task' as const },
    'pay removed': { rateMinMinor: null, rateCurrency: null, rateUnit: null },
    'pay added': { rateMinMinor: 5000, rateCurrency: 'GBP', rateUnit: 'hour' as const },
  };
  const editCases = (Object.keys(edits) as (keyof typeof edits)[]).flatMap((edit) =>
    (['submit first', 'edit first'] as const).map((order) => ({ edit, order })),
  );

  it.each(editCases)('submit against a listing edit ($edit), $order', async ({ edit, order }) => {
    const draft = await makeDraft();
    if (edit === 'pay added') {
      await database.db.update(jobs).set(edits['pay removed']).where(eq(jobs.id, draft.job.id));
    }
    const change = (db: Db) =>
      db.transaction(async (tx) => {
        await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(eq(jobs.id, draft.job.id))
          .for('no key update');
        await tx.update(jobs).set(edits[edit]).where(eq(jobs.id, draft.job.id));
        await tx.insert(jobListingDetails).values({ jobId: draft.job.id, revision: 2 });
      });
    if (order === 'submit first') {
      const [result] = await lockRace(database, {
        first: (db) => draft.submit(db),
        pauseAfter: jobForShare,
        second: change,
        waitsOn: jobForUpdate,
      });
      expect(result.status).toBe('in_assessment');
      expect(
        (await applicationEvents(draft.applicationId))['application.submitted']?.payload,
      ).toMatchObject({ revision: 1 });
    } else {
      const [, result] = await lockRace(database, {
        first: change,
        second: (db) => outcome(draft.submit(db)),
        waitsOn: jobForShare,
      });
      expect(result).toBe('job_changed');
      expect((await snapshot(draft.expert.id)).applications).toMatchObject([
        { status: 'draft', cvFileId: null },
      ]);
    }
  });

  it.each(
    (['close', 'pause'] as const).flatMap((action) =>
      (['submit first', 'action first'] as const).map((order) => ({ action, order })),
    ),
  )('submit against $action, $order', async ({ action, order }) => {
    const draft = await makeDraft();
    const closing = action === 'close';
    const change = (db: Db) =>
      db.transaction(async (tx) => {
        if (closing) {
          await tx
            .select({ id: jobs.id })
            .from(jobs)
            .where(eq(jobs.id, draft.job.id))
            .for('no key update');
          await tx
            .update(jobs)
            .set({ status: 'closed', closedAt: new Date() })
            .where(eq(jobs.id, draft.job.id));
          return;
        }
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, draft.project.id))
          .for('no key update');
        await tx
          .update(projects)
          .set({ status: 'paused' })
          .where(eq(projects.id, draft.project.id));
      });
    if (order === 'submit first') {
      const [result] = await lockRace(database, {
        first: (db) => draft.submit(db),
        pauseAfter: closing ? jobForShare : projectForShare,
        second: change,
        waitsOn: closing ? jobForUpdate : projectForUpdate,
      });
      expect(result.status).toBe('in_assessment');
    } else {
      const [, result] = await lockRace(database, {
        first: change,
        second: (db) => outcome(draft.submit(db)),
        waitsOn: closing ? jobForShare : projectForShare,
      });
      expect(result).toBe(closing ? 'job_closed' : 'job_paused');
      expect((await snapshot(draft.expert.id)).applications).toMatchObject([{ status: 'draft' }]);
    }
  });

  it.each(['submit first', 'attach first'] as const)(
    'submit against attaching a new CV, %s',
    async (order) => {
      const draft = await makeDraft();
      const newer = await addCv(draft.expert.id);
      const submit = (db: Db) => outcome<unknown>(draft.submit(db));
      const replace = (db: Db) => attach(db, draft.expert.id, newer);
      const [first, second] = await lockRace<unknown, unknown>(database, {
        first: order === 'submit first' ? submit : replace,
        pauseAfter: userForUpdate,
        userId: draft.expert.id,
        second: order === 'submit first' ? replace : submit,
        waitsOn: userForUpdate,
      });
      if (order === 'submit first') {
        expect(first).toMatchObject({ status: 'in_assessment' });
        expect(await getApplicationCv(database.db, draft.applicationId)).toMatchObject({
          fileId: draft.fileId,
        });
      } else {
        // The page showed the older CV, so Submit must not use the newer one.
        expect(second).toBe('details_changed');
        expect((await snapshot(draft.expert.id)).applications).toMatchObject([
          { status: 'draft', cvFileId: null },
        ]);
      }
    },
  );

  it.each(['start first', 'edit first'] as const)(
    'start against a structure edit, %s',
    async (order) => {
      const { job } = await makeListing();
      const expert = await signIn();
      const start = (db: Db) => startApplication(deps(db), expert.id, { jobId: job.id });
      /** Like the real edit, it refuses once anyone has started. */
      const edit = (db: Db) =>
        db.transaction(async (tx) => {
          await tx
            .select({ id: jobs.id })
            .from(jobs)
            .where(eq(jobs.id, job.id))
            .for('no key update');
          const started = await tx
            .select({ id: applications.id })
            .from(applications)
            .where(eq(applications.jobId, job.id))
            .limit(1);
          if (started.length > 0) return 'job_steps_locked';
          await tx.insert(jobSteps).values({ jobId: job.id, position: 5, kind: 'contract' });
          return 'saved';
        });
      if (order === 'start first') {
        const [{ applicationId }, edited] = await lockRace(database, {
          first: start,
          pauseAfter: jobForShare,
          second: edit,
          waitsOn: jobForUpdate,
        });
        expect(edited).toBe('job_steps_locked');
        expect(await readStates(applicationId)).toHaveLength(4);
      } else {
        const [edited, { applicationId }] = await lockRace(database, {
          first: edit,
          second: start,
          waitsOn: jobForShare,
        });
        expect(edited).toBe('saved');
        expect(await readStates(applicationId)).toHaveLength(5);
      }
    },
  );
});
