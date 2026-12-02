import {
  applicationSteps,
  applications,
  assessmentAttempts,
  assessmentResultBaselines,
  assessmentTimestampText,
  assessmentVersions,
  eraseExpertPersonalData,
  events,
  expertProfiles,
  expertStepResults,
  newId,
  resultChangeNotices,
  stepWaivers,
  users,
  type ApplicationStatus,
  type StepKind,
} from '@aptura/db';
import { and, DrizzleQueryError, eq, inArray, sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import * as eventWriter from '../../core/events/record-event.js';
import { createLogger } from '../../core/logger.js';
import * as consent from '../../core/pipeline/consent.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { voidAndQueueAttempt } from './change.js';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertQuiz, signInOps } from '../../testing/jobs.js';
import {
  makeApplication,
  makeApplicationStep,
  makeJob,
  makeJobStep,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';

const database = useTestDatabase();
const privateText = 'Private text that must not be shown.';

async function setup(kind: StepKind = 'assessment') {
  const db = database.db;
  const { browser, app, ops } = await signInOps(db);
  const expert = await insertAccount(db, 'expert');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expert.id, job.id);
  const assessmentId =
    kind === 'assessment' || kind === 'project_test' ? await insertQuiz(db, ops.id) : null;
  for (const [index, proof] of (['cv', 'details'] as const).entries()) {
    if (proof === kind) continue;
    const definition = await makeJobStep(db, job.id, index + 1, proof);
    const proofStep = await makeApplicationStep(db, application, definition.id);
    await db
      .update(applicationSteps)
      .set({ status: 'passed' })
      .where(eq(applicationSteps.id, proofStep.id));
  }
  const definition = await makeJobStep(db, job.id, 3, kind, assessmentId);
  const step = await makeApplicationStep(db, application, definition.id);
  await db
    .update(applications)
    .set({ status: 'submitted', submittedAt: new Date() })
    .where(eq(applications.id, application.id));
  const input = { applicationId: application.id };
  /** Everything a decision, waiver or acknowledgement could change. */
  const saved = async () => ({
    application: await db.select().from(applications).where(eq(applications.id, application.id)),
    steps: await db
      .select()
      .from(applicationSteps)
      .where(eq(applicationSteps.applicationId, application.id))
      .orderBy(applicationSteps.id),
    waivers: await db.select().from(stepWaivers).where(eq(stepWaivers.applicationStepId, step.id)),
    notices: await db
      .select()
      .from(resultChangeNotices)
      .where(eq(resultChangeNotices.applicationStepId, step.id)),
    // Signing in also records an event, so only read this application's.
    history: await db
      .select()
      .from(events)
      .where(
        and(eq(events.expertId, expert.id), inArray(events.subjectId, [application.id, step.id])),
      ),
    results: await db
      .select()
      .from(expertStepResults)
      .where(eq(expertStepResults.expertId, expert.id)),
  });
  return { db, browser, app, expert, ops, job, application, step, input, assessmentId, saved };
}

/** Makes the only unfinished step a CV one that has passed, so ops can pass. */
async function setupReady() {
  const sample = await setup('cv');
  await sample.db
    .update(applicationSteps)
    .set({ status: 'passed' })
    .where(eq(applicationSteps.id, sample.step.id));
  return sample;
}

it('needs an ops session to list, open or pass, and changes nothing without one', async () => {
  const { app, expert, input, saved } = await setupReady();
  const before = await saved();
  const signedOut = new TestBrowser(app);
  const wrongRole = new TestBrowser(app);
  await wrongRole.signIn('expert', expert.email);
  for (const [browser, site, status] of [
    [signedOut, 'ops', 401],
    [wrongRole, 'expert', 403],
  ] as const) {
    expect((await browser.query(site, 'applications.opsList', {})).status).toBe(status);
    expect((await browser.query(site, 'applications.opsGet', input)).status).toBe(status);
    expect((await browser.mutate(site, 'applications.pass', input)).status).toBe(status);
  }
  expect(await saved()).toEqual(before);
});

it('refuses every action that is off, before it changes anything', async () => {
  const { db, browser, step, input, saved } = await setup();
  await db.insert(resultChangeNotices).values({
    applicationStepId: step.id,
    revision: 1,
    state: 'failed',
    score: 37,
    changedAt: new Date(),
  });
  const before = await saved();
  // No route exists for these.
  for (const [name, body] of [
    ['decline', { ...input, visibleReason: privateText }],
    ['reopen', input],
    ['waive', { ...input, reason: privateText }],
    ['acknowledgeResultChange', { applicationStepId: step.id, revision: 1 }],
  ] as const) {
    const call = await browser.mutate('ops', `applications.${name}`, body);
    expect(call.status, name).toBe(404);
    expect(call.raw).not.toContain(privateText);
  }
  // Pass takes an application and nothing else, so it can't carry a waiver.
  for (const extra of [
    { waiver: null },
    { waiver: { reason: privateText } },
    { visibleReason: privateText },
  ]) {
    const call = await browser.mutate('ops', 'applications.pass', { ...input, ...extra });
    expect(call.error?.data.reason).toBe('invalid_input');
    expect(call.raw).not.toContain(privateText);
  }
  expect(await saved()).toEqual(before);
});

it('paginates ties and preserves microseconds', async () => {
  const { db, browser, job, application } = await setup();
  const clients = await Promise.all([makeUser(db, 'expert'), makeUser(db, 'expert')]);
  const [first, second] = await Promise.all(
    clients.map((expert) => makeApplication(db, expert.id, job.id)),
  );
  if (!first || !second) throw new Error('Missing applicants');
  const ties = [first.id, second.id].sort().reverse();
  for (const id of ties) {
    await db
      .update(applications)
      .set({ statusChangedAt: sql`'2026-11-30T10:00:00.000002Z'::timestamptz` })
      .where(eq(applications.id, id));
  }
  await db
    .update(applications)
    .set({ statusChangedAt: sql`'2026-11-30T10:00:00.000001Z'::timestamptz` })
    .where(eq(applications.id, application.id));
  let cursor: string | undefined;
  for (const id of [...ties, application.id]) {
    const page = await browser.query<{
      items: { applicationId: string }[];
      nextCursor: string | null;
    }>('ops', 'applications.opsList', { jobId: job.id, limit: 1, cursor });
    expect(page.status).toBe(200);
    expect(page.data?.items).toMatchObject([{ applicationId: id }]);
    cursor = page.data?.nextCursor ?? undefined;
  }
  expect(cursor).toBeUndefined();
});

interface Review {
  details: Record<string, unknown> | null;
  actions: Record<string, unknown>;
}

const profile = {
  legalName: 'Taylor Morgan',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: 'https://www.linkedin.com/in/taylor-morgan-example',
  weeklyHoursAvailable: 18,
  hourlyRateMinor: 12_550,
  rateCurrency: 'GBP',
};
const shownDetails = {
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: profile.linkedinUrl,
  weeklyHoursAvailable: 18,
  hourlyRate: { minor: 12_550, currency: 'GBP' },
};

it('shows ops only the named details, as they are now', async () => {
  const { db, browser, app, expert, input } = await setup();
  await db.update(expertProfiles).set(profile).where(eq(expertProfiles.userId, expert.id));
  const read = () => browser.query<Review>('ops', 'applications.opsGet', input);

  const review = await read();
  expect(review.status).toBe(200);
  expect(review.data).toMatchObject({ expert: { id: expert.id, name: profile.legalName } });
  // Exact, so a new profile column can't appear here by itself.
  expect(review.data?.details).toEqual(shownDetails);
  expect(review.raw).not.toContain(profile.phone);
  expect(review.raw).not.toContain(expert.email);

  // These are current details, so a later change shows.
  await db
    .update(expertProfiles)
    .set({ weeklyHoursAvailable: 6, hourlyRateMinor: null, rateCurrency: null })
    .where(eq(expertProfiles.userId, expert.id));
  expect((await read()).data?.details).toEqual({
    ...shownDetails,
    weeklyHoursAvailable: 6,
    hourlyRate: null,
  });

  // The list doesn't need details, and other people can't read them.
  const list = await browser.query('ops', 'applications.opsList', {});
  expect(list.raw).not.toContain(profile.linkedinUrl);
  const portal = new TestBrowser(app);
  await portal.signIn('expert', expert.email);
  const refused = await portal.query('expert', 'applications.opsGet', input);
  expect(refused.status).toBe(403);
  expect(refused.raw).not.toContain(profile.linkedinUrl);
});

const detailStatuses = {
  draft: false,
  submitted: true,
  in_assessment: true,
  passed: true,
  declined: false,
  offered: true,
  onboarding: true,
  ready: true,
  staffed: true,
  withdrawn: false,
} satisfies Record<ApplicationStatus, boolean>;

it('shows details only while the application is submitted and still going', async () => {
  const { db, browser, expert, input } = await setup();
  await db.update(expertProfiles).set(profile).where(eq(expertProfiles.userId, expert.id));
  const at = new Date();
  for (const [status, shown] of Object.entries(detailStatuses) as [ApplicationStatus, boolean][]) {
    await db
      .update(applications)
      .set({
        // The database keeps the submitted time, even for a draft here.
        status,
        decidedAt: status === 'declined' ? at : null,
        withdrawnAt: status === 'withdrawn' ? at : null,
      })
      .where(eq(applications.id, input.applicationId));
    const review = await browser.query<Review>('ops', 'applications.opsGet', input);
    expect(review.status, status).toBe(200);
    expect(review.data?.details, status).toEqual(shown ? shownDetails : null);
    if (!shown) expect(review.raw).not.toContain(profile.linkedinUrl);
  }
});

it('shows nothing private for an erased expert, and refuses a pass', async () => {
  const { db, browser, ops, expert, input } = await setupReady();
  await db.update(expertProfiles).set(profile).where(eq(expertProfiles.userId, expert.id));
  await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: ops.id }));
  // Put some back, so this test doesn't only prove that the profile is empty.
  await db
    .execute(sql`ALTER TABLE public.expert_profiles DISABLE TRIGGER USER`)
    .then(() =>
      db
        .update(expertProfiles)
        .set({ linkedinUrl: profile.linkedinUrl })
        .where(eq(expertProfiles.userId, expert.id)),
    )
    .finally(() => db.execute(sql`ALTER TABLE public.expert_profiles ENABLE TRIGGER USER`));

  const review = await browser.query<Review>('ops', 'applications.opsGet', input);
  expect(review.status).toBe(200);
  expect(review.data).toMatchObject({
    expert: { name: null },
    details: null,
    decision: null,
    nextAction: { owner: 'none', code: 'expert_erased' },
    actions: { pass: 'expert_erased' },
  });
  expect(review.raw).not.toContain(profile.linkedinUrl);
  expect(review.raw).not.toContain(profile.legalName);
  const before = await db.$count(events, eq(events.type, 'application.passed'));
  const passed = await browser.mutate('ops', 'applications.pass', input);
  expect(passed.error?.data.reason).toBe('expert_erased');
  expect(await db.$count(events, eq(events.type, 'application.passed'))).toBe(before);
});

it('refuses a pass from an ops account that is no longer active', async () => {
  const { db, browser, ops, input, saved } = await setupReady();
  const before = await saved();
  await db.update(users).set({ status: 'deactivated' }).where(eq(users.id, ops.id));
  expect((await browser.mutate('ops', 'applications.pass', input)).status).toBe(401);
  expect((await browser.query('ops', 'applications.opsGet', input)).status).toBe(401);
  expect(await saved()).toEqual(before);
});

it('refuses an application that does not exist', async () => {
  const { browser } = await setup();
  const missing = { applicationId: newId() };
  expect((await browser.query('ops', 'applications.opsGet', missing)).status).toBe(404);
  const passed = await browser.mutate('ops', 'applications.pass', missing);
  expect(passed.error?.data.reason).toBe('not_found');
});

it.each(['cv', 'details', 'assessment', 'project_test', 'identity', 'contract'] as const)(
  'lets ops pass only when an unfinished %s step allows it',
  async (kind) => {
    const { browser, expert, input, saved } = await setup(kind);
    // These are done after a pass, so they can't hold one up.
    const later = ['project_test', 'identity', 'contract'].includes(kind);
    const refusal = later ? null : 'steps_unfinished';
    const review = await browser.query<Review>('ops', 'applications.opsGet', input);
    expect(review.data?.actions).toEqual({ pass: refusal });
    const before = await saved();
    const call = await browser.mutate('ops', 'applications.pass', input);
    if (refusal !== null) {
      expect(call.error?.data.reason).toBe(refusal);
      // This includes that no decision time was saved.
      expect(await saved()).toEqual(before);
      return;
    }
    expect(call.data).toEqual({ ...input, status: 'passed' });
    const after = await saved();
    expect(after.application).toMatchObject([{ status: 'passed' }]);
    expect(after.waivers).toEqual([]);
    expect(after.history).toMatchObject([
      {
        type: 'application.passed',
        expertId: expert.id,
        payload: { from: 'submitted', to: 'passed', waivedSteps: 0 },
      },
    ]);
  },
);

it('saves one pass when ops sends it twice', async () => {
  const { db, browser, ops, input, saved } = await setupReady();
  const first = await browser.mutate('ops', 'applications.pass', input);
  expect(first.data).toEqual({ ...input, status: 'passed' });
  const after = await saved();
  expect(after.application).toMatchObject([
    { status: 'passed', decidedBy: ops.id, decidedAt: expect.any(Date) },
  ]);
  const repeat = await browser.mutate('ops', 'applications.pass', input);
  expect(repeat.error?.data.reason).toBe('stale_state');
  expect(await saved()).toEqual(after);

  // A late repeat can't move an application back from a later status either.
  for (const status of ['offered', 'onboarding', 'ready', 'staffed', 'withdrawn'] as const) {
    await db
      .update(applications)
      .set({ status, withdrawnAt: status === 'withdrawn' ? new Date() : null })
      .where(eq(applications.id, input.applicationId));
    const review = await browser.query<Review>('ops', 'applications.opsGet', input);
    expect(review.data?.actions).toEqual({ pass: 'stale_state' });
    const late = await browser.mutate('ops', 'applications.pass', input);
    expect(late.error?.data.reason).toBe('stale_state');
    expect((await saved()).application).toMatchObject([{ status }]);
  }
  expect((await saved()).history).toEqual(after.history);
});

it('saves the exact decision time, with its microseconds', async () => {
  const { db, browser, input } = await setupReady();
  const readClock = consent.readDecisionClock;
  const clocks: string[] = [];
  const clock = vi.spyOn(consent, 'readDecisionClock').mockImplementation(async (tx) => {
    // A `Date` would lose these last three digits.
    const exact = (await readClock(tx)).replace(/\d{3}Z$/, '457Z');
    clocks.push(exact);
    return exact;
  });
  try {
    const result = await browser.mutate('ops', 'applications.pass', input);
    expect(result.error?.data.reason).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
  const [saved] = await db
    .select({
      decidedAt: assessmentTimestampText<string | null>(applications.decidedAt),
      statusChangedAt: assessmentTimestampText<string>(applications.statusChangedAt),
    })
    .from(applications)
    .where(eq(applications.id, input.applicationId));
  expect(saved?.decidedAt).toBe(clocks.at(-1));
  expect(saved?.decidedAt).toMatch(/\.\d{3}457Z$/);
  // A trigger sets this from its own time.
  expect(saved?.statusChangedAt).not.toBe(saved?.decidedAt);
});

const databaseFailure = { name: 'Error', cause: { name: 'PostgresError', sqlState: 'P7001' } };

it.each([
  { kind: 'an ordinary error', logged: { name: 'Error' } },
  { kind: 'a database error', logged: databaseFailure },
  { kind: 'a nested database error', logged: { name: 'Error', cause: databaseFailure } },
])('rolls everything back and logs nothing private after $kind', async ({ kind, logged }) => {
  const { db, ops, input, saved } = await setupReady();
  const before = await saved();
  // This puts its argument in a real Postgres error's message and detail.
  // Drizzle's error also lists it as a query parameter.
  const name = sql.identifier(`fail_${newId().replaceAll('-', '')}`);
  await db.execute(sql`
    CREATE FUNCTION public.${name}(reason text) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION USING ERRCODE = 'P7001', MESSAGE = reason, DETAIL = reason;
    END; $$
  `);
  const logs: string[] = [];
  const browser = new TestBrowser(
    createTestApp(db, {
      // The app's real logger. A plain one would skip the error cleaning.
      log: createLogger('api', {
        write: (line: string) => {
          logs.push(line);
        },
      }),
    }),
  );
  await browser.signIn('ops', ops.email);
  const record = eventWriter.recordModuleEvent;
  const thrown: unknown[] = [];
  const failure = vi.spyOn(eventWriter, 'recordModuleEvent').mockImplementation(async (...args) => {
    const result = await record(...args);
    if (args[2].type !== 'application.passed') return result;
    let error: unknown = new Error(privateText);
    if (kind !== 'an ordinary error') {
      try {
        await args[0].execute(sql`SELECT public.${name}(${privateText})`);
      } catch (cause) {
        error = kind === 'a database error' ? cause : new Error(privateText, { cause });
      }
    }
    thrown.push(error);
    throw error;
  });
  try {
    const response = await browser.mutate('ops', 'applications.pass', input);
    expect(response.status).toBe(500);
    expect(response.raw).not.toContain(privateText);
    const failures = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(({ msg }) => msg === 'procedure failed');
    expect(failures).toHaveLength(1);
    expect(response.error?.data.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(failures[0]).toMatchObject({
      level: 'error',
      requestId: response.error?.data.requestId,
      procedure: 'applications.pass',
      code: 'INTERNAL_SERVER_ERROR',
    });
    // Swarm M6 adds runtime stack frames; the private message must still be absent.
    expect(failures[0]?.['err']).toMatchObject(logged);
    expect(JSON.stringify(failures[0])).not.toContain(privateText);
  } finally {
    failure.mockRestore();
  }
  // Check that the error had the private text, so this test can't pass by accident.
  expect(thrown).toHaveLength(1);
  if (kind === 'an ordinary error') {
    expect(thrown[0]).toMatchObject({ message: privateText });
  } else {
    const query = kind === 'a database error' ? thrown[0] : (thrown[0] as { cause: unknown }).cause;
    expect(query).toBeInstanceOf(DrizzleQueryError);
    expect(query).toMatchObject({
      params: [privateText],
      cause: { name: 'PostgresError', message: privateText, detail: privateText },
    });
  }
  expect(logs.join('')).not.toContain(privateText);
  expect(await saved()).toEqual(before);
});

it('says when a paused account cannot start its quiz', async () => {
  const { db, browser, expert, input } = await setup();
  await db
    .update(expertProfiles)
    .set({ poolStatus: 'paused' })
    .where(eq(expertProfiles.userId, expert.id));
  const paused = await browser.query('ops', 'applications.opsGet', input);
  expect(paused.data).toMatchObject({
    pausedQuiz: true,
    nextAction: { owner: 'ops', code: 'account_restricted' },
  });
  for (const status of ['offered', 'onboarding', 'ready', 'staffed'] as const) {
    await db.update(applications).set({ status }).where(eq(applications.id, input.applicationId));
    const review = await browser.query('ops', 'applications.opsGet', input);
    expect(review.data).toMatchObject({ pausedQuiz: false });
  }
});

it('still shows ops a saved result change, with no way to acknowledge it', async () => {
  const { db, browser, step, input } = await setup();
  await db
    .update(applications)
    .set({ status: 'passed' })
    .where(eq(applications.id, input.applicationId));
  await db.insert(resultChangeNotices).values({
    applicationStepId: step.id,
    revision: 1,
    state: 'failed',
    score: 37,
    changedAt: new Date(),
  });
  const review = await browser.query<Review>('ops', 'applications.opsGet', input);
  expect(review.data).toMatchObject({
    notices: [{ applicationStepId: step.id, state: 'failed', score: 37, acknowledgedAt: null }],
  });
  expect(review.data?.actions).toEqual({ pass: 'stale_state' });
});

it.each(['newer fail', 'newer pass', 'correction', 'void', 'expiry'] as const)(
  'refuses a pass before the worker has saved a %s, and changes nothing',
  async (scenario) => {
    const { db, browser, app, expert, input, step, assessmentId, saved } = await setup();
    if (!assessmentId) throw new Error('Missing fixture assessment');
    const [version] = await db
      .select()
      .from(assessmentVersions)
      .where(eq(assessmentVersions.assessmentId, assessmentId));
    if (!version) throw new Error('Missing fixture version');
    const key = { assessmentId, expertId: expert.id, kind: 'assessment' as const };
    async function saveAttempt(attemptNumber: number, passed: boolean, score: number) {
      if (!version) throw new Error('Missing fixture version');
      const id = newId();
      const at = new Date(Date.now() - 90_000 + attemptNumber * 1_000);
      await db.insert(assessmentAttempts).values({
        id,
        assessmentId: key.assessmentId,
        expertId: expert.id,
        assessmentVersionId: version.id,
        ...input,
        applicationStepId: step.id,
        attemptNumber,
        status: 'graded',
        endReason: 'handed_in',
        startedAt: at,
        submittedAt: at,
        endedAt: at,
        gradedAt: at,
        passed,
        finalScore: score,
      });
      return id;
    }
    if (scenario === 'expiry') {
      const baselineId = newId();
      const decidedAt = new Date(Date.now() - 172_800_000);
      const expiresAt = new Date(Date.now() - 86_400_000);
      const result = {
        ...key,
        status: 'passed' as const,
        score: 89,
        decidedAt,
        expiresAt,
        sourceApplicationId: input.applicationId,
      };
      await db
        .insert(assessmentResultBaselines)
        .values({ ...result, id: baselineId, updatedAt: decidedAt });
      await db.insert(expertStepResults).values({ ...result, sourceBaselineId: baselineId });
      await db
        .update(applicationSteps)
        .set({
          status: 'passed',
          score: 89,
          completedAt: decidedAt,
          carriedOver: true,
          resultBaselineId: baselineId,
        })
        .where(eq(applicationSteps.id, step.id));
    } else {
      const failed = scenario === 'newer pass';
      const attemptId = await saveAttempt(1, !failed, failed ? 42 : 92);
      const handle = buildJobHandlers(app.deps)['pipeline.reconcile_attempt'];
      if (!handle) throw new Error('Missing reconcile handler');
      await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
      if (scenario === 'newer fail') await saveAttempt(2, false, 39);
      if (scenario === 'newer pass') await saveAttempt(2, true, 96);
      if (scenario === 'correction')
        await db
          .update(assessmentAttempts)
          .set({ finalScore: 83 })
          .where(eq(assessmentAttempts.id, attemptId));
      if (scenario === 'void') await db.transaction((tx) => voidAndQueueAttempt(tx, attemptId));
    }

    // Nothing is waiting to update a result that has only expired. It needs a retake.
    const refusal = scenario === 'expiry' ? 'steps_unfinished' : 'result_updating';
    const before = await saved();
    const review = await browser.query<Review>('ops', 'applications.opsGet', input);
    expect(review.data?.actions).toEqual({ pass: refusal });
    const attempt = await browser.mutate('ops', 'applications.pass', input);
    expect(attempt.error?.data.reason).toBe(refusal);
    expect(await saved()).toEqual(before);
  },
);
