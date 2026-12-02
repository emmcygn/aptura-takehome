import {
  applications,
  assessmentAttempts,
  assessmentVersions,
  expertProfiles,
  jobListingDetails,
  jobs,
  jobSteps,
  newId,
  projects,
  type ApplicationStatus,
  type JobStatus,
  type ProjectStatus,
} from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  makeApplication,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import type { JobDetails } from './listings.js';

const database = useTestDatabase();
let target: TestApp;
beforeEach(async () => {
  target = createTestApp(database.db);
  // Start each test with no listings, without deleting anything.
  await database.db
    .update(jobs)
    .set({ status: 'closed', closedAt: new Date() })
    .where(eq(jobs.status, 'published'));
});

async function signIn(role: 'expert' | 'ops' = 'expert') {
  const user = await insertAccount(database.db, role);
  const browser = new TestBrowser(target);
  expect((await browser.signIn(role, user.email)).status).toBe(200);
  return { id: user.id, browser };
}
type Expert = Awaited<ReturnType<typeof signIn>>;

async function makeListing(
  options: { status?: JobStatus; project?: ProjectStatus; evergreen?: boolean } = {},
) {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const project = await makeProject(db, ops.id);
  await db
    .update(projects)
    .set({
      status: options.project ?? 'active',
      clientName: 'Secret Client Ltd',
      description: 'Internal notes about the client',
    })
    .where(eq(projects.id, project.id));
  const job = await makeJob(db, ops.id, options.evergreen === true ? null : project.id);
  const status = options.status ?? 'published';
  await db
    .update(jobs)
    .set({
      status,
      publishedAt: status === 'draft' ? null : new Date(),
      closedAt: status === 'closed' ? new Date() : null,
    })
    .where(eq(jobs.id, job.id));
  return { ops, job };
}

const get = (who: Expert, jobId: string) =>
  who.browser.query<JobDetails>('expert', 'jobs.get', { jobId });

describe('access', () => {
  it('is for signed-in experts', async () => {
    const { job } = await makeListing();
    const signedOut = new TestBrowser(target);
    const ops = await signIn('ops');
    for (const [path, input] of [
      ['jobs.list', {}],
      ['jobs.get', { jobId: job.id }],
    ] as const) {
      expect((await signedOut.query('expert', path, input)).error?.data.reason).toBe('signed_out');
      expect((await ops.browser.query('ops', path, input)).error?.data.reason).toBe('wrong_role');
    }
  });
});

describe('jobs.list', () => {
  type Page = { jobs: { id: string; pay: unknown }[]; nextCursor: unknown };

  it('shows published jobs on active projects, and evergreen jobs, without private fields', async () => {
    const shown = [await makeListing(), await makeListing({ evergreen: true })];
    await makeListing({ status: 'draft' });
    await makeListing({ status: 'closed' });
    for (const project of ['draft', 'paused', 'completed', 'archived'] as const) {
      await makeListing({ project });
    }
    const expert = await signIn();
    const result = await expert.browser.query<Page>('expert', 'jobs.list', {});
    expect(result.data?.jobs.map(({ id }) => id).sort()).toEqual(
      shown.map(({ job }) => job.id).sort(),
    );
    expect(result.raw).not.toMatch(/Secret Client|Internal notes|score|createdBy/);
  });

  it('shows each job’s whole pay exactly, or none', async () => {
    const cases = [
      [
        { rateMinMinor: 5050, rateCurrency: 'GBP', rateUnit: 'hour' },
        { minMinor: 5050, maxMinor: null, currency: 'GBP', rateUnit: 'hour' },
      ],
      [
        { rateMinMinor: 700, rateMaxMinor: 900, rateCurrency: 'USD', rateUnit: 'task' },
        { minMinor: 700, maxMinor: 900, currency: 'USD', rateUnit: 'task' },
      ],
      [
        { rateMaxMinor: 12000, rateCurrency: 'JPY', rateUnit: 'case' },
        { minMinor: null, maxMinor: 12000, currency: 'JPY', rateUnit: 'case' },
      ],
      [null, null],
    ] as const;
    const expected = new Map<string, unknown>();
    for (const [pay, shown] of cases) {
      const { job } = await makeListing();
      if (pay !== null) await database.db.update(jobs).set(pay).where(eq(jobs.id, job.id));
      expected.set(job.id, shown);
    }
    const expert = await signIn();
    const result = await expert.browser.query<Page>('expert', 'jobs.list', {});
    expect(new Map(result.data?.jobs.map(({ id, pay }) => [id, pay]))).toEqual(expected);
  });

  it.each(['microseconds', 'IDs'] as const)('pages by exact %s', async (difference) => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) ids.push((await makeListing()).job.id);
    ids.sort();
    // By time, the lowest ID comes first. With the same time, the highest does.
    for (const [index, id] of ids.entries()) {
      const micros = difference === 'IDs' ? 0 : 9 - index;
      await database.db.execute(
        sql`update jobs set published_at = ${`2026-01-01T00:00:00.00010${micros}Z`}::timestamptz where id = ${id}`,
      );
    }
    if (difference === 'IDs') ids.reverse();
    const expert = await signIn();
    const seen: string[] = [];
    let cursor: unknown;
    do {
      const page = await expert.browser.query<Page>('expert', 'jobs.list', {
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...(page.data?.jobs.map(({ id }) => id) ?? []));
      cursor = page.data?.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
  });

  it('refuses a bad cursor', async () => {
    const expert = await signIn();
    for (const publishedAt of ['2026-13-01T00:00:00.000000Z', '0000-01-01T00:00:00.000000Z']) {
      const result = await expert.browser.query('expert', 'jobs.list', {
        cursor: { publishedAt, id: newId() },
      });
      expect(result.error?.data.reason).toBe('invalid_input');
    }
  });
});

describe('jobs.get', () => {
  it('returns the revision, whole pay, requirements and step times', async () => {
    const { db } = database;
    const { ops, job } = await makeListing();
    const { assessment, version } = await makeAssessment(db, ops.id);
    const cv = await makeJobStep(db, job.id, 1, 'cv');
    await db
      .update(jobSteps)
      .set({ config: { estimatedMinutes: 7 } })
      .where(eq(jobSteps.id, cv.id));
    await makeJobStep(db, job.id, 2, 'details');
    const quiz = await makeJobStep(db, job.id, 3, 'assessment', assessment.id);
    await db
      .update(jobs)
      .set({ rateMaxMinor: 9000, rateCurrency: 'GBP', rateUnit: 'case' })
      .where(eq(jobs.id, job.id));
    await db
      .insert(jobListingDetails)
      .values({ jobId: job.id, revision: 3, requirements: ['Two years of SQL'] });
    const expert = await signIn();
    const minutes = async () => (await get(expert, job.id)).data?.steps.map((step) => step.minutes);

    expect((await get(expert, job.id)).data).toMatchObject({
      revision: 3,
      requirements: ['Two years of SQL'],
      pay: { minMinor: null, maxMinor: 9000, currency: 'GBP', rateUnit: 'case' },
      steps: [
        { kind: 'cv', minutes: 7 },
        { kind: 'details', minutes: 5 },
        { id: quiz.id, title: 'SQL quiz', minutes: 15 },
      ],
      totalMinutes: 27,
      apply: { mode: 'start', applicationId: null },
    });

    // An open attempt keeps the version it started with. Others see the latest.
    const application = await makeApplication(db, expert.id, job.id);
    await db.insert(assessmentAttempts).values({
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      attemptNumber: 1,
    });
    await db.insert(assessmentVersions).values({
      assessmentId: assessment.id,
      version: 2,
      content: { questions: [] },
      passScore: 70,
      timeLimitSeconds: 90,
      publishedAt: new Date(),
      createdBy: ops.id,
    });
    expect(await minutes()).toEqual([7, 5, 15]);
    const other = await signIn();
    const seen = (await get(other, job.id)).data;
    expect(seen?.steps[2]?.minutes).toBe(2);
    expect(seen?.apply).toEqual({ mode: 'start', applicationId: null });
    expect((await get(expert, job.id)).data?.apply).toEqual({
      mode: 'continue',
      applicationId: application.id,
    });
  });

  it.each<[JobStatus, ProjectStatus, ApplicationStatus | null, string]>([
    ['draft', 'active', null, 'not_found'],
    ['draft', 'active', 'draft', 'not_found'],
    ['closed', 'active', null, 'not_found'],
    ['published', 'paused', null, 'not_found'],
    ['closed', 'active', 'draft', 'closed'],
    ['published', 'paused', 'draft', 'paused'],
    ['published', 'completed', 'draft', 'closed'],
    ['closed', 'active', 'submitted', 'applied'],
    ['published', 'paused', 'submitted', 'applied'],
    ['published', 'active', 'draft', 'continue'],
  ])('%s job, %s project, %s application: %s', async (status, project, applied, expected) => {
    const { job } = await makeListing({ status, project });
    const expert = await signIn();
    if (applied !== null) {
      const { id } = await makeApplication(database.db, expert.id, job.id);
      await database.db
        .update(applications)
        .set({ status: applied, submittedAt: applied === 'draft' ? null : new Date() })
        .where(eq(applications.id, id));
    }
    const result = await get(expert, job.id);
    expect(result.data?.apply.mode ?? result.error?.data.reason).toBe(expected);
  });

  it('tells a blocked expert, but lets a paused one start', async () => {
    const { job } = await makeListing();
    const expert = await signIn();
    const other = await signIn();
    for (const [poolStatus, mode, accountPaused] of [
      ['blocked', 'blocked', false],
      ['paused', 'start', true],
      ['active', 'start', false],
    ] as const) {
      await database.db
        .update(expertProfiles)
        .set({ poolStatus })
        .where(eq(expertProfiles.userId, expert.id));
      expect((await get(expert, job.id)).data).toMatchObject({ accountPaused, apply: { mode } });
      expect((await get(other, job.id)).data?.accountPaused).toBe(false);
    }
  });
});
