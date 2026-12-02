import { applications, events, jobs, newId, projectAssignments, projects } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertProject, jobInput, signInOps } from '../../testing/jobs.js';
import { addDemoEvergreenJobs } from './demo.js';

/* Evergreen jobs: always open, no project, and never staffed directly. */

const database = useTestDatabase();

const terms = {
  rateMinor: 12_500,
  currency: 'EUR',
  rateUnit: 'hour',
  hoursPerWeek: 10,
  startsOn: null,
} as const;

async function makeEvergreen(ops: Awaited<ReturnType<typeof signInOps>>) {
  const created = await ops.browser.mutate<{ jobId: string; revision: number }>(
    'ops',
    'jobs.create',
    jobInput(null, { title: `Always open ${newId()}` }),
  );
  expect(created.error, JSON.stringify(created.error)).toBeUndefined();
  return created.data!;
}

describe('creating an evergreen job', () => {
  it('saves a job with no project, publishes it, and records a null project', async () => {
    const ops = await signInOps(database.db);
    const { jobId, revision } = await makeEvergreen(ops);
    const [draft] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(draft).toMatchObject({ projectId: null, status: 'draft' });

    const read = await ops.browser.query<{ job: { projectId: string | null }; canReopen: boolean }>(
      'ops',
      'jobs.opsGet',
      { jobId },
    );
    expect(read.data?.job.projectId).toBeNull();
    expect(read.data?.canReopen).toBe(true);

    const published = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision });
    expect(published.error, JSON.stringify(published.error)).toBeUndefined();
    const [open] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(open).toMatchObject({ projectId: null, status: 'published' });

    const created = await database.db.select().from(events).where(eq(events.subjectId, jobId));
    expect(created.find(({ type }) => type === 'job.created')?.payload).toEqual({
      projectId: null,
    });
    const list = await ops.browser.query<{ items: { id: string; project: unknown }[] }>(
      'ops',
      'jobs.opsList',
      {},
    );
    expect(list.data?.items.find(({ id }) => id === jobId)?.project).toBeNull();
  });

  it('still refuses a project job whose project is archived', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id, 'archived');
    const result = await ops.browser.mutate('ops', 'jobs.create', jobInput(projectId));
    expect(result.error?.data.reason).toBe('project_unavailable');
  });

  it('can still be moved onto a project before anyone applies, but never back', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await makeEvergreen(ops);
    const moved = await ops.browser.mutate('ops', 'jobs.update', {
      jobId,
      revision: 1,
      input: jobInput(projectId, { title: 'Moved onto a project' }),
    });
    expect(moved.error, JSON.stringify(moved.error)).toBeUndefined();
    const back = await ops.browser.mutate('ops', 'jobs.update', {
      jobId,
      revision: 2,
      input: jobInput(null, { title: 'Moved onto a project' }),
    });
    expect(back.error?.data.reason).toBe('project_unavailable');
  });
});

describe('applying to an evergreen job', () => {
  it('lets an expert list and start it like any other job', async () => {
    const ops = await signInOps(database.db);
    const { jobId, revision } = await makeEvergreen(ops);
    await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision });

    const account = await insertAccount(database.db, 'expert');
    const expert = new TestBrowser(ops.app);
    expect((await expert.signIn('expert', account.email)).status).toBe(200);
    const listed = await expert.query<{ jobs: { id: string }[] }>('expert', 'jobs.list', {});
    expect(listed.data?.jobs.map(({ id }) => id)).toContain(jobId);

    const started = await expert.mutate<{ applicationId: string }>('expert', 'applications.start', {
      jobId,
    });
    expect(started.error, JSON.stringify(started.error)).toBeUndefined();
    const [application] = await database.db
      .select()
      .from(applications)
      .where(eq(applications.id, started.data!.applicationId));
    expect(application).toMatchObject({ jobId, expertId: account.id });
  });
});

describe('staffing an evergreen application', () => {
  it('refuses to assign a ready evergreen application to any project', async () => {
    const { db } = database;
    const app = createTestApp(db);
    const ops = await insertAccount(db, 'ops');
    const browser = new TestBrowser(app);
    expect((await browser.signIn('ops', ops.email)).status).toBe(200);
    const projectId = await insertProject(db, ops.id);
    const expert = await insertAccount(db, 'expert');
    const jobId = newId();
    await db.insert(jobs).values({
      id: jobId,
      projectId: null,
      title: 'Always open',
      description: 'Talent pool',
      status: 'published',
      publishedAt: new Date(),
      createdBy: ops.id,
    });
    const applicationId = newId();
    const past = new Date('2026-01-01T00:00:00Z');
    await db.insert(applications).values({
      id: applicationId,
      jobId,
      expertId: expert.id,
      status: 'ready',
      submittedAt: past,
      statusChangedAt: past,
    });

    const ready = await browser.query<{ items: unknown[] }>('ops', 'staffing.readyExperts', {
      projectId,
    });
    expect(ready.data?.items).toEqual([]);

    const reply = await browser.mutate('ops', 'staffing.assign', {
      projectId,
      expertId: expert.id,
      expected: { applicationId, consentId: newId(), terms },
    });
    expect(reply.error).toBeUndefined();
    // Consent, offers and assignments are all tied to a project, which this job lacks.
    expect(reply.data).not.toMatchObject({ status: 'assigned' });
    expect(reply.data).not.toMatchObject({ status: 'already_assigned' });
    expect(await db.select().from(projectAssignments)).toEqual([]);
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
    expect(project?.status).toBe('active');
    await app.app.close();
  });
});

describe('the made-up evergreen jobs', () => {
  it('adds one published talent-pool job for each domain, and only once', async () => {
    await signInOps(database.db);
    await addDemoEvergreenJobs(database.db);
    await addDemoEvergreenJobs(database.db);
    const rows = (await database.db.select().from(jobs)).filter(
      ({ projectId, title }) => projectId === null && title.endsWith('(ongoing)'),
    );
    expect(rows.map(({ title }) => title).sort()).toEqual([
      'Clinical reviewers (ongoing)',
      'Financial analysts (ongoing)',
      'Legal reviewers (ongoing)',
    ]);
    expect(rows.every(({ status }) => status === 'published')).toBe(true);
    expect(rows.flatMap(({ domains }) => domains).sort()).toEqual([
      'finance',
      'healthcare',
      'legal',
    ]);
  });
});
