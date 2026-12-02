import {
  assessments,
  events,
  jobListingDetails,
  jobSteps,
  jobs,
  projects,
  users,
} from '@aptura/db';
import type { StepKind } from '@aptura/db/enums';
import type { JobPay } from '@aptura/domain';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import {
  insertApplication,
  insertProject,
  insertQuiz,
  jobInput,
  signInOps,
} from '../../testing/jobs.js';
import type { JobInput, JobUpdateInput } from './schemas.js';

const database = useTestDatabase();

type Ops = Awaited<ReturnType<typeof signInOps>>;

async function create(ops: Ops, input: JobInput) {
  const result = await ops.browser.mutate<{ jobId: string; revision: number }>(
    'ops',
    'jobs.create',
    input,
  );
  expect(result.error, JSON.stringify(result.error)).toBeUndefined();
  return result.data!;
}

const update = (ops: Ops, jobId: string, revision: number, input: JobUpdateInput) =>
  ops.browser.mutate<{ revision: number; changed: boolean }>('ops', 'jobs.update', {
    jobId,
    revision,
    input,
  });

const jobEvents = async (jobId: string) =>
  database.db.select().from(events).where(eq(events.subjectId, jobId)).orderBy(asc(events.id));

/** Every row a job write can change, to check that a refusal wrote nothing. */
const savedRows = async (jobId: string) => ({
  job: await database.db.select().from(jobs).where(eq(jobs.id, jobId)),
  details: await database.db
    .select()
    .from(jobListingDetails)
    .where(eq(jobListingDetails.jobId, jobId)),
  steps: await database.db
    .select()
    .from(jobSteps)
    .where(eq(jobSteps.jobId, jobId))
    .orderBy(asc(jobSteps.position)),
  events: await jobEvents(jobId),
});

interface ReadJob {
  canReopen: boolean;
  missing: string[];
  job: { projectId: string | null; pay: JobPay | null };
}
const read = async (ops: Ops, jobId: string) => {
  const result = await ops.browser.query<ReadJob>('ops', 'jobs.opsGet', { jobId });
  expect(result.error, JSON.stringify(result.error)).toBeUndefined();
  return result.data!;
};

const hour = (minMinor: number | null, maxMinor: number): JobPay =>
  minMinor === null
    ? { currency: 'GBP', rateUnit: 'hour', minMinor: null, maxMinor }
    : { currency: 'GBP', rateUnit: 'hour', minMinor, maxMinor };

describe('who can use the job procedures', () => {
  it('refuses signed-out users and experts, and gives an expert nothing', async () => {
    const app = createTestApp(database.db);
    const anonymous = new TestBrowser(app);
    const signedOut = await anonymous.query('ops', 'jobs.opsList', {});
    expect(signedOut.error?.data.reason).toBe('signed_out');

    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(app);
    await browser.signIn('expert', expert.email);
    const wrong = await browser.query('expert', 'jobs.opsList', {});
    expect(wrong.error?.data.reason).toBe('wrong_role');
    const throughOps = await browser.query('ops', 'jobs.opsList', {});
    expect(throughOps.error).toBeDefined();
    const options = await browser.query('expert', 'jobs.opsOptions');
    expect(options.error?.data.reason).toBe('wrong_role');
    for (const [path, input] of [
      ['jobs.create', jobInput('0198b3c4-0000-7000-8000-000000000002')],
      ['jobs.publish', { jobId: '0198b3c4-0000-7000-8000-000000000002', revision: 1 }],
      ['jobs.close', { jobId: '0198b3c4-0000-7000-8000-000000000002' }],
    ] as const) {
      const refused = await browser.mutate('expert', path, input);
      expect(refused.error?.data.reason, path).toBe('wrong_role');
    }
  });

  it('lists projects and attachable quizzes for a new job', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const result = await ops.browser.query<{
      projects: { id: string; selectable: boolean }[];
      quizzes: { id: string }[];
    }>('ops', 'jobs.opsOptions');
    expect(result.data?.projects).toContainEqual(
      expect.objectContaining({ id: projectId, selectable: true }),
    );
    expect(result.data?.quizzes.map((item) => item.id)).toContain(quiz);
  });

  it('refuses an ops user who has been deactivated since signing in', async () => {
    const ops = await signInOps(database.db);
    await database.db.update(users).set({ status: 'suspended' }).where(eq(users.id, ops.ops.id));
    const projectId = await insertProject(database.db, ops.ops.id);
    const result = await ops.browser.mutate('ops', 'jobs.create', jobInput(projectId));
    expect(result.error).toBeDefined();
    expect(await database.db.select().from(jobs)).not.toContainEqual(
      expect.objectContaining({ createdBy: ops.ops.id }),
    );
  });
});

describe('creating a job', () => {
  it('saves the job, its details, the steps in order and one event', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const first = await insertQuiz(database.db, ops.ops.id);
    const second = await insertQuiz(database.db, ops.ops.id, { timeLimitSeconds: 1800 });
    const { jobId, revision } = await create(
      ops,
      jobInput(projectId, {
        assessmentIds: [second, first],
        estimates: { cv: 4, details: 6, identity: 7, contract: 12 },
        skills: [' Python ', 'python', 'SQL'],
      }),
    );
    expect(revision).toBe(1);

    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job).toMatchObject({
      status: 'draft',
      createdBy: ops.ops.id,
      skills: ['python', 'sql'],
      rateUnit: null,
    });
    const steps = await database.db
      .select()
      .from(jobSteps)
      .where(eq(jobSteps.jobId, jobId))
      .orderBy(asc(jobSteps.position));
    expect(steps.map((step) => [step.kind, step.assessmentId])).toEqual([
      ['cv', null],
      ['details', null],
      ['assessment', second],
      ['assessment', first],
      ['identity', null],
      ['contract', null],
    ]);
    expect(steps.filter((step) => step.kind !== 'assessment').map((s) => s.config)).toEqual([
      { estimatedMinutes: 4 },
      { estimatedMinutes: 6 },
      { estimatedMinutes: 7 },
      { estimatedMinutes: 12 },
    ]);
    const [details] = await database.db
      .select()
      .from(jobListingDetails)
      .where(eq(jobListingDetails.jobId, jobId));
    expect(details).toMatchObject({ revision: 1, requirements: ['Five years of experience'] });
    const written = await jobEvents(jobId);
    expect(written.map((event) => [event.type, event.payload])).toEqual([
      ['job.created', { projectId }],
    ]);
  });

  it.each([
    ['an empty title', { title: '   ' }],
    ['a long title', { title: 'x'.repeat(161) }],
    ['too many requirements', { requirements: Array.from({ length: 21 }, (_, i) => `r${i}`) }],
    ['too many tags', { skills: Array.from({ length: 31 }, (_, i) => `s${i}`) }],
    ['a time of zero', { estimates: { cv: 0, details: 5, identity: 5, contract: 10 } }],
    ['a time over 240', { estimates: { cv: 3, details: 241, identity: 5, contract: 10 } }],
  ])('refuses %s and saves nothing', async (_name, change) => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const before = (await database.db.select().from(jobs)).length;
    const result = await ops.browser.mutate(
      'ops',
      'jobs.create',
      jobInput(projectId, change as Partial<JobInput>),
    );
    expect(result.error?.data.reason).toBe('invalid_input');
    expect(await database.db.select().from(jobs)).toHaveLength(before);
  });

  it('refuses unavailable quizzes and archived projects', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    for (const options of [
      { status: 'draft' as const },
      { status: 'archived' as const },
      { published: false },
    ]) {
      const quiz = await insertQuiz(database.db, ops.ops.id, options);
      const result = await ops.browser.mutate(
        'ops',
        'jobs.create',
        jobInput(projectId, { assessmentIds: [quiz] }),
      );
      expect(result.error?.data.reason).toBe('quiz_unavailable');
    }
    const archived = await insertProject(database.db, ops.ops.id, 'archived');
    const result = await ops.browser.mutate('ops', 'jobs.create', jobInput(archived));
    expect(result.error?.data.reason).toBe('project_unavailable');
  });
});

describe('pay', () => {
  const cases: [string, JobPay][] = [
    [
      'an hourly single rate',
      { currency: 'GBP', rateUnit: 'hour', minMinor: 5000, maxMinor: 5000 },
    ],
    ['a per-task range', { currency: 'USD', rateUnit: 'task', minMinor: 2000, maxMinor: 3000 }],
    ['a per-case cap', { currency: 'EUR', rateUnit: 'case', minMinor: null, maxMinor: 9000 }],
    ['a yen rate', { currency: 'JPY', rateUnit: 'hour', minMinor: 6000, maxMinor: 6000 }],
  ];

  it.each(cases)('saves %s whole and reads it back', async (_name, pay) => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId, { pay }));
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job).toMatchObject({
      rateMinMinor: pay.minMinor,
      rateMaxMinor: pay.maxMinor,
      rateCurrency: pay.currency,
      rateUnit: pay.rateUnit,
    });
    const read = await ops.browser.query<{ job: { pay: JobPay | null } }>('ops', 'jobs.opsGet', {
      jobId,
    });
    expect(read.data?.job.pay).toEqual(pay);
  });

  it.each([
    [
      'a minimum with no maximum',
      { currency: 'GBP', rateUnit: 'hour', minMinor: 100, maxMinor: null },
    ],
    [
      'a minimum above the maximum',
      { currency: 'GBP', rateUnit: 'hour', minMinor: 200, maxMinor: 100 },
    ],
    ['a day rate', { currency: 'GBP', rateUnit: 'day', minMinor: 100, maxMinor: 100 }],
    ['a made-up currency', { currency: 'XYZ', rateUnit: 'hour', minMinor: 100, maxMinor: 100 }],
    ['a lower-case currency', { currency: 'gbp', rateUnit: 'hour', minMinor: 100, maxMinor: 100 }],
    ['a fractional amount', { currency: 'GBP', rateUnit: 'hour', minMinor: 1.5, maxMinor: 2 }],
    ['an unknown key', { currency: 'GBP', rateUnit: 'hour', minMinor: 1, maxMinor: 1, extra: 1 }],
    ['no unit', { currency: 'GBP', minMinor: 1, maxMinor: 1 }],
  ])('refuses %s', async (_name, pay) => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const result = await ops.browser.mutate('ops', 'jobs.create', {
      ...jobInput(projectId),
      pay,
    });
    expect(result.error?.data.reason).toBe('invalid_input');
  });

  it('counts a changed unit or currency as an edit, even with the same amounts', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId, { pay: hour(5000, 5000) }));

    const unit = await update(
      ops,
      jobId,
      1,
      jobInput(projectId, { pay: { ...hour(5000, 5000), rateUnit: 'task' } }),
    );
    expect(unit.data).toEqual({ jobId, revision: 2, changed: true });
    const currency = await update(
      ops,
      jobId,
      2,
      jobInput(projectId, {
        pay: { currency: 'USD', rateUnit: 'task', minMinor: 5000, maxMinor: 5000 },
      }),
    );
    expect(currency.data).toMatchObject({ revision: 3, changed: true });
    const removed = await update(ops, jobId, 3, jobInput(projectId, { pay: null }));
    expect(removed.data).toMatchObject({ revision: 4 });
    const [cleared] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(cleared).toMatchObject({
      rateMinMinor: null,
      rateMaxMinor: null,
      rateCurrency: null,
      rateUnit: null,
    });
    const added = await update(ops, jobId, 4, jobInput(projectId, { pay: hour(null, 7000) }));
    expect(added.data).toMatchObject({ revision: 5 });
    const written = (await jobEvents(jobId)).filter((event) => event.type === 'job.updated');
    expect(written.map((event) => event.payload)).toEqual([
      { changedFields: ['pay'], revision: 2, pay: { ...hour(5000, 5000), rateUnit: 'task' } },
      {
        changedFields: ['pay'],
        revision: 3,
        pay: { currency: 'USD', rateUnit: 'task', minMinor: 5000, maxMinor: 5000 },
      },
      { changedFields: ['pay'], revision: 4, pay: null },
      { changedFields: ['pay'], revision: 5, pay: hour(null, 7000) },
    ]);
  });

  describe('that an older job saved as a minimum only', () => {
    const minimumOnly = (minMinor: number): JobPay => ({
      currency: 'GBP',
      rateUnit: 'hour',
      minMinor,
      maxMinor: null,
    });

    async function legacyJob() {
      const ops = await signInOps(database.db);
      const projectId = await insertProject(database.db, ops.ops.id);
      const { jobId } = await create(ops, jobInput(projectId));
      await database.db
        .update(jobs)
        .set({ rateMinMinor: 4000, rateMaxMinor: null, rateCurrency: 'GBP', rateUnit: 'hour' })
        .where(eq(jobs.id, jobId));
      return { ops, projectId, jobId };
    }

    it('is kept when an edit leaves the pay as it was', async () => {
      const { ops, projectId, jobId } = await legacyJob();
      const pay = (await read(ops, jobId)).job.pay;
      expect(pay).toEqual(minimumOnly(4000));
      const result = await update(ops, jobId, 1, jobInput(projectId, { title: 'Retitled', pay }));
      expect(result.error).toBeUndefined();
      expect(result.data).toMatchObject({ revision: 2, changed: true });
      expect((await read(ops, jobId)).job.pay).toEqual(minimumOnly(4000));
      expect((await jobEvents(jobId)).at(-1)?.payload).toEqual({
        changedFields: ['title'],
        revision: 2,
        pay: minimumOnly(4000),
      });
    });

    it.each<[string, JobPay]>([
      ['a different minimum', minimumOnly(4500)],
      ['a different unit', { ...minimumOnly(4000), rateUnit: 'task' }],
      ['a different currency', { ...minimumOnly(4000), currency: 'USD' }],
    ])('cannot be changed to %s with no maximum', async (_name, pay) => {
      const { ops, projectId, jobId } = await legacyJob();
      const before = await savedRows(jobId);
      const result = await update(ops, jobId, 1, jobInput(projectId, { title: 'Retitled', pay }));
      expect(result.error).toMatchObject({
        message: 'Enter the rate or the most you will pay.',
        data: { reason: 'invalid_input' },
      });
      expect(await savedRows(jobId)).toEqual(before);
    });

    it('can be replaced with a maximum only', async () => {
      const { ops, projectId, jobId } = await legacyJob();
      const result = await update(ops, jobId, 1, jobInput(projectId, { pay: hour(null, 9000) }));
      expect(result.data).toMatchObject({ revision: 2, changed: true });
      expect((await read(ops, jobId)).job.pay).toEqual(hour(null, 9000));
    });
  });

  it.each<[string, JobPay | null]>([
    ['no pay', null],
    ['a range', hour(4000, 5000)],
  ])('cannot change %s to a minimum only', async (_name, pay) => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId, { pay }));
    const before = await savedRows(jobId);
    const result = await update(
      ops,
      jobId,
      1,
      jobInput(projectId, {
        pay: { currency: 'GBP', rateUnit: 'hour', minMinor: 4000, maxMinor: null },
      }),
    );
    expect(result.error).toMatchObject({
      message: 'Enter the rate or the most you will pay.',
      data: { reason: 'invalid_input' },
    });
    expect(await savedRows(jobId)).toEqual(before);
  });
});

describe('editing', () => {
  it('writes nothing when the same values are saved again', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const input = jobInput(projectId, { assessmentIds: [quiz], pay: hour(1000, 2000) });
    const { jobId } = await create(ops, input);
    const stepsBefore = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId));
    const [jobBefore] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));

    const again = await update(ops, jobId, 1, input);
    expect(again.data).toEqual({ jobId, revision: 1, changed: false });
    const [jobAfter] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(jobAfter).toEqual(jobBefore);
    expect(await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId))).toEqual(
      stepsBefore,
    );
    expect((await jobEvents(jobId)).map((event) => event.type)).toEqual(['job.created']);
  });

  it('adds exactly one to the revision for a change, and keeps other step settings', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    await database.db
      .update(jobSteps)
      .set({ config: { estimatedMinutes: 3, note: 'kept' } })
      .where(eq(jobSteps.jobId, jobId));
    const changed = await update(
      ops,
      jobId,
      1,
      jobInput(projectId, {
        title: 'Lead analyst',
        requirements: [],
        estimates: { cv: 9, details: 5, identity: 5, contract: 10 },
      }),
    );
    expect(changed.data).toMatchObject({ revision: 2, changed: true });
    const steps = await database.db
      .select()
      .from(jobSteps)
      .where(eq(jobSteps.jobId, jobId))
      .orderBy(asc(jobSteps.position));
    expect(steps[0]?.config).toEqual({ estimatedMinutes: 9, note: 'kept' });
    const [updated] = (await jobEvents(jobId)).filter((event) => event.type === 'job.updated');
    expect(updated?.payload).toEqual({
      changedFields: ['title', 'requirements', 'estimates'],
      revision: 2,
      pay: null,
    });
  });

  it('gives a legacy job with no details row revision 1, and 2 after its first change', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    await database.db.delete(jobListingDetails).where(eq(jobListingDetails.jobId, jobId));
    const read = await ops.browser.query<{ job: { revision: number } }>('ops', 'jobs.opsGet', {
      jobId,
    });
    expect(read.data?.job.revision).toBe(1);
    const result = await update(ops, jobId, 1, jobInput(projectId, { title: 'Changed' }));
    expect(result.data).toMatchObject({ revision: 2 });
  });

  it('returns stale_state for an old revision and changes nothing', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    await update(ops, jobId, 1, jobInput(projectId, { title: 'First' }));
    const stale = await update(ops, jobId, 1, jobInput(projectId, { title: 'Second' }));
    expect(stale.error?.data.reason).toBe('stale_state');
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.title).toBe('First');
  });

  it('returns not_found for a job that does not exist', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const missing = await update(
      ops,
      '00000000-0000-4000-8000-000000000000',
      1,
      jobInput(projectId),
    );
    expect(missing.error?.data.reason).toBe('not_found');
  });

  it('rebuilds the steps for an unused job and keeps them fixed once someone applies', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const otherProject = await insertProject(database.db, ops.ops.id);
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));

    const added = await update(ops, jobId, 1, jobInput(projectId, { assessmentIds: [quiz] }));
    expect(added.data).toMatchObject({ revision: 2 });
    expect(
      (await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId))).map(
        (s) => s.kind,
      ),
    ).toContain('assessment');

    await insertApplication(database.db, jobId);
    const removeQuiz = await update(ops, jobId, 2, jobInput(projectId, { assessmentIds: [] }));
    expect(removeQuiz.error?.data.reason).toBe('job_steps_locked');
    const move = await update(ops, jobId, 2, jobInput(otherProject, { assessmentIds: [quiz] }));
    expect(move.error?.data.reason).toBe('job_steps_locked');
    const text = await update(
      ops,
      jobId,
      2,
      jobInput(projectId, {
        assessmentIds: [quiz],
        title: 'Still editable',
        estimates: { cv: 8, details: 5, identity: 5, contract: 10 },
      }),
    );
    expect(text.data).toMatchObject({ revision: 3, changed: true });
  });

  it('refuses structure changes on a job with steps it does not manage', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    await database.db.delete(jobSteps).where(eq(jobSteps.jobId, jobId));
    await database.db.insert(jobSteps).values([
      { jobId, position: 1, kind: 'cv' },
      { jobId, position: 2, kind: 'details' },
      { jobId, position: 3, kind: 'identity' },
    ]);
    const read = await ops.browser.query<{ structure: { locked: boolean; reason: string } }>(
      'ops',
      'jobs.opsGet',
      { jobId },
    );
    expect(read.data?.structure).toEqual({ locked: true, reason: 'unmanaged' });
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const refused = await update(ops, jobId, 1, jobInput(projectId, { assessmentIds: [quiz] }));
    expect(refused.error?.data.reason).toBe('job_steps_unmanaged');
    const kinds = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId));
    expect(kinds).toHaveLength(3);
    const text = await update(ops, jobId, 1, jobInput(projectId, { title: 'Retitled' }));
    expect(text.data).toMatchObject({ revision: 2 });
  });

  it('saves other changes to a job with no project, and keeps it without one', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    await database.db
      .update(jobs)
      .set({ projectId: null, status: 'published', publishedAt: new Date() })
      .where(eq(jobs.id, jobId));

    const result = await update(ops, jobId, 1, {
      ...jobInput(projectId, { title: 'Join the pool' }),
      projectId: null,
    });
    expect(result.error).toBeUndefined();
    expect(result.data).toEqual({ jobId, revision: 2, changed: true });
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job).toMatchObject({ title: 'Join the pool', projectId: null, status: 'published' });
    expect((await jobEvents(jobId)).at(-1)).toMatchObject({
      type: 'job.updated',
      payload: { changedFields: ['title'], revision: 2, pay: null },
    });
  });

  it('never removes a project, and needs one for a new job', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    const before = await savedRows(jobId);
    const removed = await update(ops, jobId, 1, {
      ...jobInput(projectId, { title: 'Retitled' }),
      projectId: null,
    });
    expect(removed.error?.data.reason).toBe('project_unavailable');
    expect(await savedRows(jobId)).toEqual(before);

    const created = await ops.browser.mutate('ops', 'jobs.create', {
      ...jobInput(projectId),
      projectId: null,
    });
    expect(created.error?.data.reason).toBe('invalid_input');
  });

  it('keeps at least one requirement or skill on a published job', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    const published = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(published.error).toBeUndefined();

    const before = await savedRows(jobId);
    const both = await update(
      ops,
      jobId,
      1,
      jobInput(projectId, { title: 'Retitled', requirements: [], skills: [] }),
    );
    expect(both.error).toMatchObject({
      message: 'A published job needs at least one requirement or skill.',
      data: { reason: 'job_needs_requirement' },
    });
    expect(await savedRows(jobId)).toEqual(before);

    const skillsOnly = await update(ops, jobId, 1, jobInput(projectId, { requirements: [] }));
    expect(skillsOnly.data).toMatchObject({ revision: 2, changed: true });
    const beforeLast = await savedRows(jobId);
    const last = await update(ops, jobId, 2, jobInput(projectId, { requirements: [], skills: [] }));
    expect(last.error?.data.reason).toBe('job_needs_requirement');
    expect(await savedRows(jobId)).toEqual(beforeLast);
  });

  it('lets a draft have no requirement or skill', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    const result = await update(
      ops,
      jobId,
      1,
      jobInput(projectId, { requirements: [], skills: [] }),
    );
    expect(result.data).toMatchObject({ revision: 2, changed: true });
  });

  it('allows a text fix on a published job that could not be published now', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const input = jobInput(projectId, { requirements: [], skills: [], assessmentIds: [quiz] });
    const { jobId } = await create(ops, input);
    // An older listing can be live with no requirement or skill.
    await database.db
      .update(jobs)
      .set({ status: 'published', publishedAt: new Date() })
      .where(eq(jobs.id, jobId));
    await database.db.update(projects).set({ status: 'paused' }).where(eq(projects.id, projectId));
    await database.db
      .update(assessments)
      .set({ status: 'archived' })
      .where(eq(assessments.id, quiz));
    const result = await update(ops, jobId, 1, { ...input, title: 'Typo fixed' });
    expect(result.error).toBeUndefined();
    expect(result.data).toMatchObject({ revision: 2, changed: true });
  });
});

describe('publishing and closing', () => {
  it('publishes, repeats without a second event, closes and reopens', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));

    const published = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(published.data).toMatchObject({ status: 'published', revision: 1, changed: true });
    const repeat = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(repeat.data).toMatchObject({ changed: false });
    const [live] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(live?.publishedAt).not.toBeNull();

    const closed = await ops.browser.mutate('ops', 'jobs.close', { jobId });
    expect(closed.data).toMatchObject({ status: 'closed', changed: true });
    const closedAgain = await ops.browser.mutate('ops', 'jobs.close', { jobId });
    expect(closedAgain.data).toMatchObject({ changed: false });
    const reopened = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(reopened.data).toMatchObject({ status: 'published', changed: true });
    const [again] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(again).toMatchObject({ status: 'published', closedAt: null });
    expect(again?.publishedAt).toEqual(live?.publishedAt);

    expect((await jobEvents(jobId)).map((event) => [event.type, event.payload])).toEqual([
      ['job.created', { projectId }],
      ['job.published', { reopened: false, revision: 1, pay: null }],
      ['job.closed', { cause: 'ops' }],
      ['job.published', { reopened: true, revision: 1, pay: null }],
    ]);
  });

  it('refuses a draft close, and a publish with an old revision', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId));
    const draftClose = await ops.browser.mutate('ops', 'jobs.close', { jobId });
    expect(draftClose.error?.data.reason).toBe('job_not_open');
    await update(ops, jobId, 1, jobInput(projectId, { title: 'Moved on' }));
    const stale = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(stale.error?.data.reason).toBe('stale_state');
    expect((await jobEvents(jobId)).map((event) => event.type)).not.toContain('job.published');
  });

  it('says what is missing and refuses to publish', async () => {
    const ops = await signInOps(database.db);
    const draftProject = await insertProject(database.db, ops.ops.id, 'draft');
    const quiz = await insertQuiz(database.db, ops.ops.id);
    const { jobId } = await create(
      ops,
      jobInput(draftProject, { requirements: [], skills: [], assessmentIds: [quiz] }),
    );
    await database.db
      .update(assessments)
      .set({ status: 'archived' })
      .where(eq(assessments.id, quiz));
    const read = await ops.browser.query<{ missing: string[] }>('ops', 'jobs.opsGet', { jobId });
    expect(read.data?.missing).toEqual([
      expect.stringContaining('must be active'),
      'Add at least one requirement or skill.',
      expect.stringContaining('is not active'),
    ]);
    const result = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(result.error?.data.reason).toBe('job_not_publishable');
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(job?.status).toBe('draft');
    expect(await jobEvents(jobId)).toHaveLength(1);
  });

  it('publishes a job with quizzes', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const assessmentIds = [
      await insertQuiz(database.db, ops.ops.id),
      await insertQuiz(database.db, ops.ops.id),
    ];
    const { jobId } = await create(ops, jobInput(projectId, { assessmentIds }));
    expect(await read(ops, jobId)).toMatchObject({ missing: [], canReopen: true });
    const result = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
    expect(result.data).toMatchObject({ status: 'published', changed: true });
    expect((await jobEvents(jobId)).map((event) => event.type)).toEqual([
      'job.created',
      'job.published',
    ]);
  });

  const unsupported: [string, [StepKind, ('quiz' | 'written' | 'video_interview')?][]][] = [
    [
      'a written test, like the seeded draft',
      [['cv'], ['details'], ['assessment', 'written'], ['identity'], ['contract']],
    ],
    [
      'an interview',
      [
        ['cv'],
        ['details'],
        ['assessment', 'quiz'],
        ['assessment', 'video_interview'],
        ['identity'],
        ['contract'],
      ],
    ],
    [
      'a project test',
      [
        ['cv'],
        ['details'],
        ['assessment', 'quiz'],
        ['project_test', 'written'],
        ['identity'],
        ['contract'],
      ],
    ],
    ['a missing step', [['cv'], ['details'], ['assessment', 'quiz']]],
    [
      'steps in another order',
      [['details'], ['cv'], ['assessment', 'quiz'], ['identity'], ['contract']],
    ],
  ];

  describe.each(['draft', 'closed'] as const)('a %s job', (status) => {
    it.each(unsupported)('with %s is refused and nothing is saved', async (_name, kinds) => {
      const ops = await signInOps(database.db);
      const projectId = await insertProject(database.db, ops.ops.id);
      const { jobId } = await create(ops, jobInput(projectId));
      const steps: (typeof jobSteps.$inferInsert)[] = [];
      for (const [index, [kind, test]] of kinds.entries()) {
        const assessmentId =
          test === undefined ? null : await insertQuiz(database.db, ops.ops.id, { kind: test });
        steps.push({ jobId, position: index + 1, kind, assessmentId });
      }
      await database.db.delete(jobSteps).where(eq(jobSteps.jobId, jobId));
      await database.db.insert(jobSteps).values(steps);
      if (status === 'closed') {
        await database.db
          .update(jobs)
          .set({ status, publishedAt: new Date(), closedAt: new Date() })
          .where(eq(jobs.id, jobId));
      }

      const before = await savedRows(jobId);
      expect(await read(ops, jobId)).toMatchObject({
        missing: ['unsupported_steps'],
        canReopen: false,
      });
      const result = await ops.browser.mutate('ops', 'jobs.publish', { jobId, revision: 1 });
      expect(result.error).toMatchObject({
        message:
          'This job cannot be published yet. It has steps that are not supported yet. Only quiz jobs can be published.',
        data: { reason: 'job_not_publishable' },
      });
      expect(await savedRows(jobId)).toEqual(before);
    });
  });

  it('says a job can reopen when what stops it can be fixed, but not with no project', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId, { requirements: [], skills: [] }));
    await database.db.update(projects).set({ status: 'paused' }).where(eq(projects.id, projectId));
    const fixable = await read(ops, jobId);
    expect(fixable.missing).toHaveLength(2);
    expect(fixable.canReopen).toBe(true);

    await database.db.update(jobs).set({ projectId: null }).where(eq(jobs.id, jobId));
    expect((await read(ops, jobId)).canReopen).toBe(false);
  });
});

describe('the list', () => {
  it('lists newest first in pages that keep full timestamp precision', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push((await create(ops, jobInput(projectId, { title: `Listed ${index}` }))).jobId);
    }
    // Two jobs created in the same millisecond differ only below it.
    await database.db.execute(sqlSameMillisecond(ids[3] ?? '', ids[4] ?? ''));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await ops.browser.query<{
        items: { id: string; title: string; applicationCount: number; revision: number }[];
        nextCursor: string | null;
      }>('ops', 'jobs.opsList', { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      expect(page.error).toBeUndefined();
      seen.push(...page.data!.items.filter((item) => ids.includes(item.id)).map((i) => i.id));
      cursor = page.data!.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
    expect(seen).toEqual([...seen].sort((a, b) => ids.indexOf(b) - ids.indexOf(a)));

    const bad = await ops.browser.query('ops', 'jobs.opsList', { cursor: 'nonsense' });
    expect(bad.error?.data.reason).toBe('invalid_cursor');
    const published = await ops.browser.query<{ items: { status: string }[] }>(
      'ops',
      'jobs.opsList',
      { status: 'published' },
    );
    expect(published.data?.items.every((item) => item.status === 'published')).toBe(true);
  });

  it('counts applications and shows the project and pay', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const { jobId } = await create(ops, jobInput(projectId, { pay: hour(null, 4000) }));
    await insertApplication(database.db, jobId);
    const page = await ops.browser.query<{
      items: { id: string; applicationCount: number; pay: JobPay | null; project: unknown }[];
    }>('ops', 'jobs.opsList', { limit: 100 });
    expect(page.data?.items.find((item) => item.id === jobId)).toMatchObject({
      applicationCount: 1,
      pay: hour(null, 4000),
      project: { id: projectId },
    });
  });
});

describe('what the editor can choose', () => {
  it('offers only active quizzes with a published version, with their minutes', async () => {
    const ops = await signInOps(database.db);
    const projectId = await insertProject(database.db, ops.ops.id);
    const timed = await insertQuiz(database.db, ops.ops.id, { timeLimitSeconds: 1500 });
    const untimed = await insertQuiz(database.db, ops.ops.id);
    const draft = await insertQuiz(database.db, ops.ops.id, { status: 'draft' });
    const unpublished = await insertQuiz(database.db, ops.ops.id, { published: false });
    const { jobId } = await create(ops, jobInput(projectId));
    const read = await ops.browser.query<{
      quizzes: { id: string; estimatedMinutes: number }[];
    }>('ops', 'jobs.opsGet', { jobId });
    const offered = new Map(read.data?.quizzes.map((quiz) => [quiz.id, quiz.estimatedMinutes]));
    expect(offered.get(timed)).toBe(25);
    expect(offered.get(untimed)).toBe(15);
    expect(offered.has(draft)).toBe(false);
    expect(offered.has(unpublished)).toBe(false);
  });
});

/** Puts two jobs in the same millisecond, 100 microseconds apart. */
function sqlSameMillisecond(older: string, newer: string) {
  return sql`update jobs set created_at = case id
    when ${older}::uuid then date_trunc('milliseconds', now()) + interval '100 microseconds'
    else date_trunc('milliseconds', now()) + interval '200 microseconds' end
    where id in (${older}::uuid, ${newer}::uuid)`;
}
