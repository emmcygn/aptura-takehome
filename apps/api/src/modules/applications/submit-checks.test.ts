import {
  applications,
  applicationSteps,
  events,
  expertProfiles,
  files,
  jobs,
  newId,
  outboxMessages,
  rateLimits,
  type ApplicationStatus,
  type Db,
} from '@aptura/db';
import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { makeJob, makeJobStep } from '../../../../../packages/db/src/testing/fixtures.js';
import type { DetailsInput } from '../../core/expert-details.js';
import {
  createTestApp,
  insertAccount,
  TestBrowser,
  withTestReplica,
  type TestApp,
} from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { lockRace, userForUpdate } from '../../testing/lock-race.js';
import { startApplication, submitApplication, withdrawApplication } from './submission.js';

/*
 * Submit uses only the CV and details that the page showed. Withdraw only works
 * on a draft, so an old one can't undo a Submit.
 */

const database = useTestDatabase();
let target: TestApp;
beforeEach(async () => {
  target = createTestApp(database.db);
  await database.db.delete(rateLimits);
});

const deps = (db: Db) => ({ db, env: target.deps.env, deadline: undefined });
const detailsA: DetailsInput = {
  legalName: 'Ada Lovelace',
  phone: '+44 20 7946 0958',
  countryCode: 'GB',
  timezone: 'Europe/London',
  linkedinUrl: 'https://www.linkedin.com/in/ada-example',
  weeklyHoursAvailable: 10,
  hourlyRate: { minor: 9500, currency: 'GBP' },
};
const detailsB: DetailsInput = { ...detailsA, weeklyHoursAvailable: 4 };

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

async function makeDraft() {
  const { db } = database;
  const ops = await insertUser(db, 'ops');
  const job = await makeJob(db, ops.id);
  await makeJobStep(db, job.id, 1, 'cv');
  await makeJobStep(db, job.id, 2, 'details');
  await makeJobStep(db, job.id, 3, 'identity');
  await db
    .update(jobs)
    .set({ status: 'published', publishedAt: new Date(), projectId: null })
    .where(eq(jobs.id, job.id));
  const expert = await insertAccount(db, 'expert');
  const browser = new TestBrowser(target);
  expect((await browser.signIn('expert', expert.email)).status).toBe(200);
  /** The real save, on its own connection so it can race. */
  const save = (connection: Db = db, details: DetailsInput = detailsB) =>
    withTestReplica(connection, browser, async (replica) => {
      const result = await replica.mutate('expert', 'experts.saveMyDetails', details);
      expect(result.data).toEqual({ complete: true });
    });
  await save(db, detailsA);
  const cvA = await addCv(expert.id);
  expect(await attach(db, expert.id, cvA)).toMatchObject({ status: 'attached' });
  const cvB = await addCv(expert.id);
  const { applicationId } = await startApplication(deps(db), expert.id, { jobId: job.id });
  const shown = { cvFileId: cvA, details: detailsA };
  const submit = (connection: Db = db, changes: Partial<typeof shown> = {}) =>
    submitApplication(deps(connection), expert.id, {
      applicationId,
      revision: 1,
      ...shown,
      ...changes,
    });
  const withdraw = (connection: Db = db) =>
    withdrawApplication(deps(connection), expert.id, { applicationId });
  const replaceCv = (connection: Db = db) => attach(connection, expert.id, cvB);
  return {
    expert,
    browser,
    applicationId,
    cvA,
    cvB,
    shown,
    submit,
    withdraw,
    save,
    replaceCv,
  };
}
type Draft = Awaited<ReturnType<typeof makeDraft>>;

/** Everything Submit or Withdraw could save for this application. */
async function saved({ applicationId, expert }: Draft) {
  const { db } = database;
  const history = await db
    .select()
    .from(events)
    .where(eq(events.subjectId, applicationId))
    .orderBy(asc(events.id));
  return {
    application: await db.select().from(applications).where(eq(applications.id, applicationId)),
    steps: await db
      .select()
      .from(applicationSteps)
      .where(eq(applicationSteps.applicationId, applicationId))
      .orderBy(asc(applicationSteps.id)),
    history,
    profile: await db.select().from(expertProfiles).where(eq(expertProfiles.userId, expert.id)),
    jobs: await db.select().from(outboxMessages).orderBy(asc(outboxMessages.id)),
  };
}

/** The same, without the profile and jobs, which another person's save can change. */
async function submission(draft: Draft) {
  const { application, steps, history } = await saved(draft);
  return { application, steps, history };
}

/** What a call returned, or the reason it was refused. */
const outcome = <T>(call: Promise<T>): Promise<T | string> =>
  call.catch((error: unknown) => {
    if (error instanceof Error && 'reason' in error && typeof error.reason === 'string') {
      return error.reason;
    }
    throw error;
  });

const post = (draft: Draft, changes: Record<string, unknown> = {}) =>
  draft.browser.mutate('expert', 'applications.submit', {
    applicationId: draft.applicationId,
    revision: 1,
    ...draft.shown,
    ...changes,
  });

describe('submit checks what the page showed', () => {
  it('submits the CV and details it was shown', async () => {
    const draft = await makeDraft();
    expect((await post(draft)).data).toMatchObject({ applicationId: draft.applicationId });
    expect((await saved(draft)).application).toMatchObject([
      { status: 'submitted', cvFileId: draft.cvA },
    ]);
    const after = await saved(draft);
    expect((await post(draft)).error?.data.reason).toBe('already_applied');
    expect(await saved(draft)).toEqual(after);
  });

  it('ignores field order and spaces, the same way saving does', async () => {
    const draft = await makeDraft();
    const reordered = Object.fromEntries(Object.entries(detailsA).reverse());
    const result = await post(draft, {
      details: {
        ...reordered,
        legalName: `  ${detailsA.legalName} `,
        linkedinUrl: ` ${detailsA.linkedinUrl ?? ''}`,
        hourlyRate: { currency: 'GBP', minor: 9500 },
      },
    });
    expect(result.error?.data.reason).toBeUndefined();
  });

  it('accepts blank optional details as null', async () => {
    const draft = await makeDraft();
    const details = { ...detailsA, linkedinUrl: null, hourlyRate: null };
    await draft.save(database.db, details);
    expect((await post(draft)).error?.data.reason).toBe('details_changed');
    expect((await post(draft, { details })).error).toBeUndefined();
  });

  it('treats two names for one time zone as the same', async () => {
    const draft = await makeDraft();
    // Data from before the name was cleaned. Saving always cleans it.
    await database.db
      .update(expertProfiles)
      .set({ timezone: 'Asia/Calcutta' })
      .where(eq(expertProfiles.userId, draft.expert.id));
    for (const timezone of ['Asia/Kolkata', 'Asia/Calcutta']) {
      const changed = await outcome(
        draft.submit(database.db, {
          details: { ...detailsA, timezone, weeklyHoursAvailable: 1 },
        }),
      );
      expect(changed).toBe('details_changed');
    }
    const result = await post(draft, { details: { ...detailsA, timezone: 'Asia/Kolkata' } });
    expect(result.error).toBeUndefined();
  });

  // If a field is added to the form, this makes the test list it.
  const changes: { [K in keyof DetailsInput]: DetailsInput[K][] } = {
    legalName: ['Grace Hopper', 'Ada  Lovelace', 'ada lovelace'],
    phone: ['+44 20 7946 0959'],
    countryCode: ['US'],
    timezone: ['Europe/Paris'],
    linkedinUrl: [null, 'https://www.linkedin.com/in/someone-else'],
    weeklyHoursAvailable: [0, 11],
    hourlyRate: [
      null,
      { minor: 9501, currency: 'GBP' },
      { minor: 0, currency: 'GBP' },
      { minor: 9500, currency: 'USD' },
    ],
  };
  const cases = Object.entries(changes).flatMap(([field, values]) =>
    values.map((value) => ({ field, value })),
  );
  it.each(cases)('refuses when $field was shown as $value, and changes nothing', async (change) => {
    const draft = await makeDraft();
    const before = await saved(draft);
    const result = await post(draft, { details: { ...detailsA, [change.field]: change.value } });
    expect(result.status).toBe(409);
    expect(result.error).toMatchObject({
      data: { reason: 'details_changed', path: 'applications.submit' },
    });
    expect(await saved(draft)).toEqual(before);
  });

  it('refuses each of the exact two-tab changes, and gives nothing private away', async () => {
    for (const change of ['details', 'cv', 'both'] as const) {
      const draft = await makeDraft();
      // Tab 2 saves. Tab 1 still shows A, with no slow reply.
      if (change !== 'cv') await draft.save();
      if (change !== 'details') await draft.replaceCv();
      const before = await saved(draft);
      const refused = await post(draft);
      expect(refused.error?.data.reason, change).toBe('details_changed');
      // The message is the same whichever one changed.
      expect(refused.error?.message).toBe(
        'Your details or CV have changed. Check them, then submit again.',
      );
      for (const value of [draft.cvA, draft.cvB, detailsA.phone, detailsA.legalName]) {
        expect(refused.raw).not.toContain(value);
      }
      expect(await saved(draft)).toEqual(before);

      // After a fresh look, the person can submit what is saved now.
      const fresh = {
        cvFileId: change === 'details' ? draft.cvA : draft.cvB,
        details: change === 'cv' ? detailsA : detailsB,
      };
      expect((await post(draft, fresh)).error).toBeUndefined();
      expect((await saved(draft)).application).toMatchObject([
        { status: 'submitted', cvFileId: fresh.cvFileId },
      ]);
    }
  });

  it('refuses another CV, even an older one of this expert’s', async () => {
    const draft = await makeDraft();
    await draft.replaceCv();
    const before = await saved(draft);
    for (const cvFileId of [draft.cvA, newId()]) {
      expect((await post(draft, { cvFileId })).error?.data.reason).toBe('details_changed');
    }
    expect(await saved(draft)).toEqual(before);
  });

  it('refuses saved details that are not valid, instead of guessing', async () => {
    const draft = await makeDraft();
    await database.db
      .update(expertProfiles)
      .set({ linkedinUrl: 'http://example.com/not-linkedin' })
      .where(eq(expertProfiles.userId, draft.expert.id));
    const before = await saved(draft);
    for (const details of [detailsA, { ...detailsA, linkedinUrl: null }]) {
      expect((await post(draft, { details })).error?.data.reason).toBe('details_changed');
    }
    expect(await saved(draft)).toEqual(before);
  });

  it('refuses missing or unclear values before it changes anything', async () => {
    const draft = await makeDraft();
    const before = await saved(draft);
    for (const changes of [
      { cvFileId: undefined },
      { cvFileId: null },
      { details: undefined },
      { details: null },
      { details: { ...detailsA, phone: undefined } },
      { details: { ...detailsA, hourlyRate: undefined } },
      { details: { ...detailsA, weeklyHoursAvailable: '10' } },
      { details: { ...detailsA, extra: 'value' } },
    ]) {
      const result = await post(draft, changes);
      expect(result.error?.data.reason).toBe('invalid_input');
      expect(result.raw).not.toContain(detailsA.phone);
      expect(result.raw).not.toContain(detailsA.legalName);
    }
    expect(await saved(draft)).toEqual(before);
  });

  it.each(['details', 'cv'] as const)(
    'refuses when a %s save gets the lock first, and saves no part of the submission',
    async (kind) => {
      const draft = await makeDraft();
      const before = await submission(draft);
      const [, result] = await lockRace<unknown, unknown>(database, {
        first: (db) => (kind === 'details' ? draft.save(db) : draft.replaceCv(db)),
        pauseAfter: userForUpdate,
        userId: draft.expert.id,
        second: (db) => outcome(draft.submit(db)),
        waitsOn: userForUpdate,
      });
      expect(result).toBe('details_changed');
      // The save itself changes no part of this draft, so this also proves Submit didn't.
      const after = await submission(draft);
      expect(after.application).toEqual(before.application);
      expect(after.history).toEqual(before.history);
      expect(after.steps.map(({ status }) => status)).toEqual(
        before.steps.map(({ status }) => status),
      );
    },
  );

  it.each(['details', 'cv'] as const)(
    'submits what was shown when it gets the lock before a %s save',
    async (kind) => {
      const draft = await makeDraft();
      const [result] = await lockRace<unknown, unknown>(database, {
        first: (db) => draft.submit(db),
        pauseAfter: userForUpdate,
        userId: draft.expert.id,
        second: (db) => (kind === 'details' ? draft.save(db) : draft.replaceCv(db)),
        waitsOn: userForUpdate,
      });
      expect(result).toMatchObject({ status: 'submitted' });
      const { application, profile, history } = await saved(draft);
      expect(application).toMatchObject([{ cvFileId: draft.cvA }]);
      // Details aren't frozen at Submit, so the later save still changes the profile.
      expect(profile).toMatchObject([
        kind === 'details'
          ? { weeklyHoursAvailable: detailsB.weeklyHoursAvailable, cvFileId: draft.cvA }
          : { weeklyHoursAvailable: detailsA.weeklyHoursAvailable, cvFileId: draft.cvB },
      ]);
      expect(history.filter(({ type }) => type === 'application.submitted')).toMatchObject([
        { payload: { fileId: draft.cvA } },
      ]);
    },
  );
});

describe('withdraw only works on a draft', () => {
  it('cannot undo a Submit that got the lock first', async () => {
    const draft = await makeDraft();
    const [submitted, withdrawn] = await lockRace(database, {
      first: (db) => draft.submit(db),
      pauseAfter: userForUpdate,
      userId: draft.expert.id,
      second: (db) => outcome(draft.withdraw(db)),
      waitsOn: userForUpdate,
    });
    expect(submitted).toMatchObject({ status: 'submitted' });
    expect(withdrawn).toBe('stale_state');
    const { application, history } = await saved(draft);
    expect(application).toMatchObject([
      { status: 'submitted', cvFileId: draft.cvA, withdrawnAt: null },
    ]);
    const types = history.map(({ type }) => type);
    expect(types).toContain('application.submitted');
    expect(types).not.toContain('application.withdrawn');
  });

  it('stops a Submit when it got the lock first', async () => {
    const draft = await makeDraft();
    const [withdrawn, submitted] = await lockRace(database, {
      first: (db) => draft.withdraw(db),
      pauseAfter: userForUpdate,
      userId: draft.expert.id,
      second: (db) => outcome(draft.submit(db)),
      waitsOn: userForUpdate,
    });
    expect(withdrawn).toMatchObject({ status: 'withdrawn' });
    expect(submitted).toBe('stale_state');
    const { application, history } = await saved(draft);
    expect(application).toMatchObject([{ status: 'withdrawn', submittedAt: null, cvFileId: null }]);
    const types = history.map(({ type }) => type);
    expect(types).toContain('application.withdrawn');
    expect(types).not.toContain('application.submitted');
  });

  // Every status, so a new one has to be added here.
  const withdrawable: Record<ApplicationStatus, boolean> = {
    draft: true,
    submitted: false,
    in_assessment: false,
    passed: false,
    offered: false,
    onboarding: false,
    ready: false,
    staffed: false,
    declined: false,
    withdrawn: false,
  };
  it.each(Object.entries(withdrawable) as [ApplicationStatus, boolean][])(
    'from %s: %s, and the page is told the same',
    async (status, allowed) => {
      const draft = await makeDraft();
      const at = new Date();
      await database.db
        .update(applications)
        .set({
          status,
          submittedAt: status === 'draft' ? null : at,
          decidedAt: status === 'declined' ? at : null,
          withdrawnAt: status === 'withdrawn' ? at : null,
        })
        .where(eq(applications.id, draft.applicationId));
      const input = { applicationId: draft.applicationId };
      const page = await draft.browser.query<{ canWithdraw: boolean }>(
        'expert',
        'applications.get',
        input,
      );
      expect(page.data?.canWithdraw).toBe(allowed);
      const before = await saved(draft);
      const result = await draft.browser.mutate('expert', 'applications.withdraw', input);
      if (allowed) {
        expect(result.data).toEqual({ ...input, status: 'withdrawn' });
        return;
      }
      expect(result.error?.data.reason).toBe('stale_state');
      expect(await saved(draft)).toEqual(before);
    },
  );
});
