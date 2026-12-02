import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessments,
  events,
  jobSteps,
  jobs,
  newId,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { insertApplication, insertQuiz, jobInput } from '../../testing/jobs.js';
import type { AttemptView, StartResult, SubmitResult } from './api-types.js';
import { listLibrary } from './library.js';

/* The ops assessment library: what it lists, reuse on another job, and archive. */

const database = useTestDatabase();
let target: TestApp;

beforeEach(() => {
  target = createTestApp(database.db);
});

const QUIZ = {
  title: 'Library claims check',
  passMark: 70,
  questions: [1, 2, 3].map((number) => ({
    prompt: `Library question ${number}?`,
    options: [
      { text: `Right ${number}`, correct: true },
      { text: `Wrong ${number}`, correct: false },
    ],
  })),
};
const RIGHT = Object.fromEntries(
  [1, 2, 3].map((n) => [`q${n}`, { type: 'choices' as const, optionIds: [`q${n}o1`] }]),
);

async function signIn(role: 'ops' | 'expert') {
  const account = await insertAccount(database.db, role);
  const browser = new TestBrowser(target);
  expect((await browser.signIn(role, account.email)).error).toBeUndefined();
  return { account, browser };
}

type Row = {
  assessmentId: string;
  title: string;
  status: string;
  source: string;
  domains: string[];
  questionCount: number | null;
  passMark: number | null;
  versions: { version: number; published: boolean }[];
  jobs: { id: string; title: string; evergreen: boolean }[];
  attempts: number;
  passRate: number | null;
  canReuse: boolean;
};
type Library = { items: Row[]; targets: { id: string; evergreen: boolean }[] };

/** Ops with a job that owns a published quiz, plus a list call. */
async function world() {
  const ops = await signIn('ops');
  const jobId = newId();
  await database.db.insert(jobs).values({
    id: jobId,
    title: 'Claims reviewer',
    description: 'Review made-up claims.',
    domains: ['insurance'],
    createdBy: ops.account.id,
  });
  const call = <T>(path: string, input: object) =>
    ops.browser.mutate<T>('ops', `assessments.jobQuiz.${path}`, input);
  const created = await call<{ versionId: string; assessmentId: string }>('createDraft', {
    jobId,
    quiz: QUIZ,
  });
  const { versionId, assessmentId } = created.data!;
  expect((await call('publish', { jobId, versionId })).error).toBeUndefined();
  const library = async () => {
    const reply = await ops.browser.query<Library>('ops', 'assessments.library.list', {});
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    return { data: reply.data!, raw: reply.raw };
  };
  const reuse = (toJobId: string, id = assessmentId) =>
    ops.browser.mutate<{ changed: boolean }>('ops', 'assessments.library.reuse', {
      assessmentId: id,
      jobId: toJobId,
    });
  const evergreen = async (title = `Pool ${newId()}`) => {
    const reply = await ops.browser.mutate<{ jobId: string; revision: number }>(
      'ops',
      'jobs.create',
      jobInput(null, { title }),
    );
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    return reply.data!;
  };
  return { ops, jobId, assessmentId, versionId, library, reuse, evergreen };
}

describe('listing the library', () => {
  it('lets only ops read it', async () => {
    const expert = await signIn('expert');
    const asExpert = await expert.browser.query('expert', 'assessments.library.list', {});
    expect(asExpert.error?.data.reason).toBe('wrong_role');
  });

  it('shows rules, versions and use, and never a question or an answer', async () => {
    const w = await world();
    const written = await insertQuiz(database.db, w.ops.account.id, { kind: 'written' });
    const { data, raw } = await w.library();
    const row = data.items.find((item) => item.assessmentId === w.assessmentId)!;
    expect(row).toMatchObject({
      title: QUIZ.title,
      status: 'active',
      source: 'job_quiz',
      domains: ['insurance'],
      questionCount: 3,
      passMark: 70,
      versions: [{ version: 1, published: true }],
      jobs: [{ id: w.jobId, title: 'Claims reviewer', evergreen: true }],
      attempts: 0,
      passRate: null,
      canReuse: true,
    });
    expect(data.items.find((item) => item.assessmentId === written)).toMatchObject({
      canReuse: false,
    });
    // The whole response, as the browser receives it.
    expect(raw).not.toMatch(/correct/i);
    expect(raw).not.toContain('Library question');
    expect(raw).not.toContain('Right 1');
  });

  it('counts attempts and the pass rate', async () => {
    const w = await world();
    const expert = await signIn('expert');
    const [step] = await database.db
      .select()
      .from(jobSteps)
      .where(and(eq(jobSteps.jobId, w.jobId), eq(jobSteps.assessmentId, w.assessmentId)));
    const applicationId = newId();
    const stepId = newId();
    await database.db.insert(applications).values({
      id: applicationId,
      expertId: expert.account.id,
      jobId: w.jobId,
      status: 'in_assessment',
      submittedAt: new Date(),
    });
    await database.db.insert(applicationSteps).values({
      id: stepId,
      applicationId,
      jobId: w.jobId,
      jobStepId: step!.id,
      status: 'available',
    });
    const call = <T>(path: string, input: object) =>
      expert.browser.mutate<T>('expert', `assessments.delivery.${path}`, input);
    const started = await call<StartResult>('start', {
      target: { kind: 'application_step', applicationStepId: stepId },
      requestId: newId(),
    });
    const attemptId = started.data!.attemptId!;
    const saved = await call<{ attempt: { revision: number } }>('saveAnswers', {
      attemptId,
      saveId: newId(),
      baseRevision: 0,
      changes: RIGHT,
    });
    const done = await call<SubmitResult>('submit', {
      attemptId,
      revision: saved.data!.attempt.revision,
    });
    expect(done.data).toMatchObject({ attempt: { state: 'passed' } });

    const { data } = await w.library();
    expect(data.items.find((item) => item.assessmentId === w.assessmentId)).toMatchObject({
      attempts: 1,
      passRate: 100,
    });
  });
});

describe('reusing a quiz on another job', () => {
  it('links the same assessment to a new evergreen job, and an expert takes it', async () => {
    const w = await world();
    const pool = await w.evergreen('Clinical reviewers (ongoing)');
    const before = await w.library();
    expect(before.data.targets.find(({ id }) => id === pool.jobId)).toMatchObject({
      evergreen: true,
    });

    const reused = await w.reuse(pool.jobId);
    expect(reused.error, JSON.stringify(reused.error)).toBeUndefined();
    expect(reused.data).toEqual({ jobId: pool.jobId, assessmentId: w.assessmentId, changed: true });
    // The same assessment, not a copy: still one assessment row, now with two jobs.
    expect(
      await database.db.select().from(assessments).where(eq(assessments.id, w.assessmentId)),
    ).toHaveLength(1);
    const after = await w.library();
    const row = after.data.items.find((item) => item.assessmentId === w.assessmentId)!;
    expect(row.jobs.map(({ id }) => id).sort()).toEqual([w.jobId, pool.jobId].sort());
    expect(row.jobs.find(({ id }) => id === pool.jobId)?.evergreen).toBe(true);

    // Doing it again changes nothing.
    expect((await w.reuse(pool.jobId)).data).toMatchObject({ changed: false });
    const logged = await database.db
      .select()
      .from(events)
      .where(eq(events.subjectId, w.assessmentId));
    expect(logged.filter(({ type }) => type === 'assessment.reused')).toHaveLength(1);

    // Publish the pool job, then an expert applies and takes the shared quiz.
    expect(
      (await w.ops.browser.mutate('ops', 'jobs.publish', { jobId: pool.jobId, revision: 1 })).error,
    ).toBeUndefined();
    const expert = await signIn('expert');
    const poolStep = (
      await database.db
        .select()
        .from(jobSteps)
        .where(and(eq(jobSteps.jobId, pool.jobId), eq(jobSteps.assessmentId, w.assessmentId)))
    )[0]!;
    const applicationId = newId();
    const stepId = newId();
    await database.db.insert(applications).values({
      id: applicationId,
      expertId: expert.account.id,
      jobId: pool.jobId,
      status: 'in_assessment',
      submittedAt: new Date(),
    });
    await database.db.insert(applicationSteps).values({
      id: stepId,
      applicationId,
      jobId: pool.jobId,
      jobStepId: poolStep.id,
      status: 'available',
    });
    const call = <T>(path: string, input: object) =>
      expert.browser.mutate<T>('expert', `assessments.delivery.${path}`, input);
    const started = await call<StartResult>('start', {
      target: { kind: 'application_step', applicationStepId: stepId },
      requestId: newId(),
    });
    const attemptId = started.data!.attemptId!;
    const opened = await call<AttemptView>('getAttempt', { attemptId });
    expect(opened.raw).not.toMatch(/correct/i);
    expect(opened.raw).toContain('Right 1');
    const saved = await call<{ attempt: { revision: number } }>('saveAnswers', {
      attemptId,
      saveId: newId(),
      baseRevision: 0,
      changes: RIGHT,
    });
    const done = await call<SubmitResult>('submit', {
      attemptId,
      revision: saved.data!.attempt.revision,
    });
    expect(done.data).toMatchObject({ attempt: { state: 'passed' } });
    const [attempt] = await database.db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    expect(attempt).toMatchObject({ assessmentId: w.assessmentId, passed: true });
  });

  it('refuses a job someone has applied to, an unpublished quiz and a non-quiz', async () => {
    const w = await world();
    const pool = await w.evergreen();
    await insertApplication(database.db, pool.jobId);
    const applied = await w.reuse(pool.jobId);
    expect(applied.error?.data.reason).toBe('job_quiz_applications');

    const other = await w.evergreen();
    const draft = await insertQuiz(database.db, w.ops.account.id, { status: 'draft' });
    expect((await w.reuse(other.jobId, draft)).error?.data.reason).toBe('assessment_unpublished');
    const written = await insertQuiz(database.db, w.ops.account.id, { kind: 'written' });
    expect((await w.reuse(other.jobId, written)).error?.data.reason).toBe('not_a_quiz');
    expect((await w.reuse(newId())).error?.data.reason).toBe('not_found');
    expect((await w.reuse(other.jobId, newId())).error?.data.reason).toBe('not_found');
    expect(
      await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, other.jobId)),
    ).toHaveLength(4);
  });

  it('is for ops only', async () => {
    const w = await world();
    const expert = await signIn('expert');
    const reply = await expert.browser.mutate('expert', 'assessments.library.reuse', {
      assessmentId: w.assessmentId,
      jobId: w.jobId,
    });
    expect(reply.error?.data.reason).toBe('wrong_role');
  });
});

describe('archiving a quiz', () => {
  it('blocks new jobs, and leaves attempts and jobs that already have it alone', async () => {
    const w = await world();
    const expert = await signIn('expert');
    const [step] = await database.db
      .select()
      .from(jobSteps)
      .where(and(eq(jobSteps.jobId, w.jobId), eq(jobSteps.assessmentId, w.assessmentId)));
    const applicationId = newId();
    await database.db.insert(applications).values({
      id: applicationId,
      expertId: expert.account.id,
      jobId: w.jobId,
      status: 'in_assessment',
      submittedAt: new Date(),
    });
    const stepId = newId();
    await database.db.insert(applicationSteps).values({
      id: stepId,
      applicationId,
      jobId: w.jobId,
      jobStepId: step!.id,
      status: 'available',
    });
    const started = await expert.browser.mutate<StartResult>(
      'expert',
      'assessments.delivery.start',
      {
        target: { kind: 'application_step', applicationStepId: stepId },
        requestId: newId(),
      },
    );
    const attemptId = started.data!.attemptId!;

    const archived = await w.ops.browser.mutate('ops', 'assessments.library.archive', {
      assessmentId: w.assessmentId,
    });
    expect(archived.data).toEqual({ assessmentId: w.assessmentId, changed: true });
    expect(
      (
        await w.ops.browser.mutate('ops', 'assessments.library.archive', {
          assessmentId: w.assessmentId,
        })
      ).data,
    ).toMatchObject({ changed: false });

    // New jobs cannot take it, from the library or from the job editor.
    const pool = await w.evergreen();
    expect((await w.reuse(pool.jobId)).error?.data.reason).toBe('assessment_archived');
    const create = await w.ops.browser.mutate(
      'ops',
      'jobs.create',
      jobInput(null, { assessmentIds: [w.assessmentId] }),
    );
    expect(create.error?.data.reason).toBe('quiz_unavailable');

    // What already exists keeps working.
    const row = (await w.library()).data.items.find(
      (item) => item.assessmentId === w.assessmentId,
    )!;
    expect(row).toMatchObject({ status: 'archived', attempts: 1, canReuse: false });
    expect(row.jobs.map(({ id }) => id)).toEqual([w.jobId]);
    const [kept] = await database.db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    expect(kept).toMatchObject({ assessmentId: w.assessmentId, status: 'in_progress' });
    const opened = await expert.browser.mutate<AttemptView>(
      'expert',
      'assessments.delivery.getAttempt',
      {
        attemptId,
      },
    );
    expect(opened.error).toBeUndefined();
    const logged = await database.db
      .select()
      .from(events)
      .where(eq(events.subjectId, w.assessmentId));
    expect(logged.filter(({ type }) => type === 'assessment.archived')).toHaveLength(1);
  });

  it('refuses a draft, an unknown quiz and a new version of an archived job quiz', async () => {
    const w = await world();
    const draft = await insertQuiz(database.db, w.ops.account.id, { status: 'draft' });
    const refused = await w.ops.browser.mutate('ops', 'assessments.library.archive', {
      assessmentId: draft,
    });
    expect(refused.error?.data.reason).toBe('assessment_not_active');
    const unknown = await w.ops.browser.mutate('ops', 'assessments.library.archive', {
      assessmentId: newId(),
    });
    expect(unknown.error?.data.reason).toBe('not_found');

    await w.ops.browser.mutate('ops', 'assessments.library.archive', {
      assessmentId: w.assessmentId,
    });
    const next = await w.ops.browser.mutate<{ versionId: string }>(
      'ops',
      'assessments.jobQuiz.createVersion',
      { jobId: w.jobId, fromVersionId: w.versionId },
    );
    const publish = await w.ops.browser.mutate('ops', 'assessments.jobQuiz.publish', {
      jobId: w.jobId,
      versionId: next.data!.versionId,
    });
    expect(publish.error?.data.reason).toBe('assessment_archived');
  });
});

// Swarm M2: live /assessments said "no assessments" while seeded quizzes were in use.
// The live ops bundle predated the library page; this pins that the query lists them.
describe('the library on the demo seed', () => {
  it('lists every seeded assessment with the jobs that use it', async () => {
    const { seed } = await import('@aptura/db/seed');
    await seed(database.db, { password: 'library seed test' });
    const { items } = await listLibrary(database.db);
    const quiz = items.find(({ title }) => title === 'Clinical research fundamentals');
    expect(quiz?.jobs.length).toBeGreaterThan(0);
    expect(items.length).toBe((await database.db.select().from(assessments)).length);
  });
});
