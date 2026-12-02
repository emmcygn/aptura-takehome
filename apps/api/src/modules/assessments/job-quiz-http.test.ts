import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentVersions,
  jobs,
  jobSteps,
  newId,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT_HEADER } from '../../core/http/site.js';
import { createTestApp, insertAccount, TestBrowser, type TestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import type { AttemptView, StartResult, StartView, SubmitResult } from './api-types.js';

const database = useTestDatabase();
let target: TestApp;

beforeEach(() => {
  target = createTestApp(database.db);
});

const QUIZ = {
  title: 'Claims accuracy check',
  passMark: 70,
  questions: [1, 2, 3].map((number) => ({
    prompt: `Question ${number}?`,
    options: [
      { text: `Right ${number}`, correct: true },
      { text: `Wrong ${number}`, correct: false },
      { text: `Also wrong ${number}`, correct: false },
    ],
  })),
};
/** The option IDs the server gives the first option of each question. */
const RIGHT = Object.fromEntries(
  [1, 2, 3].map((n) => [`q${n}`, { type: 'choices' as const, optionIds: [`q${n}o1`] }]),
);

async function signIn(role: 'ops' | 'expert') {
  const account = await insertAccount(database.db, role);
  const browser = new TestBrowser(target);
  expect((await browser.signIn(role, account.email)).error).toBeUndefined();
  return { account, browser };
}

async function opsWithJob() {
  const ops = await signIn('ops');
  const jobId = newId();
  await database.db.insert(jobs).values({
    id: jobId,
    title: 'Claims reviewer',
    description: 'Review made-up claims.',
    createdBy: ops.account.id,
  });
  const call = <T>(path: string, input: object) =>
    ops.browser.mutate<T>('ops', `assessments.jobQuiz.${path}`, input);
  return { ...ops, jobId, call };
}

/** An expert whose application has reached the job's quiz step. */
async function applicant(jobId: string) {
  const expert = await signIn('expert');
  const [step] = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, jobId));
  if (step === undefined) throw new Error('The job has no quiz step');
  const applicationId = newId();
  const stepId = newId();
  await database.db.insert(applications).values({
    id: applicationId,
    expertId: expert.account.id,
    jobId,
    status: 'in_assessment',
    submittedAt: new Date(),
  });
  await database.db.insert(applicationSteps).values({
    id: stepId,
    applicationId,
    jobId,
    jobStepId: step.id,
    status: 'available',
  });
  const target = { kind: 'application_step' as const, applicationStepId: stepId };
  const call = <T>(path: string, input: object) =>
    expert.browser.mutate<T>('expert', `assessments.delivery.${path}`, input);
  return { ...expert, stepId, target, call };
}

async function publishedQuiz() {
  const ops = await opsWithJob();
  const created = await ops.call<{ versionId: string; assessmentId: string }>('createDraft', {
    jobId: ops.jobId,
    quiz: QUIZ,
  });
  const { versionId, assessmentId } = created.data!;
  expect((await ops.call('publish', { jobId: ops.jobId, versionId })).error).toBeUndefined();
  return { ops, versionId, assessmentId };
}

describe('job quiz over HTTP', () => {
  it('lets only ops use the builder, behind the account check', async () => {
    const { ops } = await publishedQuiz();
    const expert = await signIn('expert');
    const asExpert = await expert.browser.query('expert', 'assessments.jobQuiz.get', {
      jobId: ops.jobId,
    });
    expect(asExpert.error?.data.reason).toBe('wrong_role');

    const otherAccount = await ops.browser.mutate(
      'ops',
      'assessments.jobQuiz.createVersion',
      { jobId: ops.jobId, fromVersionId: newId() },
      { [ACCOUNT_HEADER]: newId() },
    );
    expect(otherAccount.error?.data.reason).toBe('session_changed');

    const own = await ops.browser.query<{ quiz: { published: { questions: unknown[] } } }>(
      'ops',
      'assessments.jobQuiz.get',
      { jobId: ops.jobId },
      { [ACCOUNT_HEADER]: ops.account.id },
    );
    expect(own.data?.quiz.published.questions).toEqual(QUIZ.questions);
  });

  it('serves the quiz to an applicant without answers, then grades it on the server', async () => {
    const { ops } = await publishedQuiz();
    const expert = await applicant(ops.jobId);

    const start = await expert.call<StartView>('getStart', { target: expert.target });
    expect(start.data?.assessment).toMatchObject({ title: QUIZ.title, itemCount: 3 });
    const started = await expert.call<StartResult>('start', {
      target: expert.target,
      requestId: newId(),
    });
    const attemptId = started.data?.attemptId;
    if (attemptId == null) throw new Error(`Start failed: ${started.raw}`);

    const opened = await expert.call<AttemptView>('getAttempt', { attemptId });
    expect(opened.data?.title).toBe(QUIZ.title);
    // Everything the browser receives before hand-in, checked as raw bytes.
    // The pass mark is a published rule experts see; the answer key is not.
    for (const raw of [start.raw, started.raw, opened.raw]) {
      expect(raw).not.toMatch(/correct/i);
    }
    expect(opened.raw).toContain('Right 1');

    const saved = await expert.call<{ attempt: { revision: number } }>('saveAnswers', {
      attemptId,
      saveId: newId(),
      baseRevision: 0,
      changes: RIGHT,
    });
    const revision = saved.data?.attempt.revision;
    if (revision === undefined) throw new Error(`Save failed: ${saved.raw}`);
    const submitted = await expert.call<SubmitResult>('submit', { attemptId, revision });
    expect(submitted.data).toMatchObject({ outcome: 'submitted', attempt: { state: 'passed' } });
    const [attempt] = await database.db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    expect(attempt).toMatchObject({ status: 'graded', finalScore: 100, passed: true });
  });

  it('holds a wrong hand-in for review (fails are held by default)', async () => {
    const { ops } = await publishedQuiz();
    const expert = await applicant(ops.jobId);
    const started = await expert.call<StartResult>('start', {
      target: expert.target,
      requestId: newId(),
    });
    const attemptId = started.data!.attemptId!;
    const wrong = Object.fromEntries(
      [1, 2, 3].map((n) => [`q${n}`, { type: 'choices' as const, optionIds: [`q${n}o2`] }]),
    );
    const saved = await expert.call<{ attempt: { revision: number } }>('saveAnswers', {
      attemptId,
      saveId: newId(),
      baseRevision: 0,
      changes: wrong,
    });
    const submitted = await expert.call<SubmitResult>('submit', {
      attemptId,
      revision: saved.data!.attempt.revision,
    });
    expect(submitted.data).toMatchObject({ attempt: { state: 'waiting' } });
  });

  it('keeps started attempts on their version and gives new applicants the next one', async () => {
    const { ops, versionId } = await publishedQuiz();
    const first = await applicant(ops.jobId);
    const started = await first.call<StartResult>('start', {
      target: first.target,
      requestId: newId(),
    });
    const firstAttempt = started.data!.attemptId!;

    const blocked = await ops.call('updateDraft', { jobId: ops.jobId, versionId, quiz: QUIZ });
    expect(blocked.error?.data.reason).toBe('job_quiz_attempted');

    const next = await ops.call<{ versionId: string; version: number }>('createVersion', {
      jobId: ops.jobId,
      fromVersionId: versionId,
    });
    expect(next.data?.version).toBe(2);
    const renamed = { ...QUIZ, title: 'Claims accuracy check v2' };
    const nextId = next.data!.versionId;
    expect(
      (await ops.call('updateDraft', { jobId: ops.jobId, versionId: nextId, quiz: renamed })).error,
    ).toBeUndefined();
    expect((await ops.call('publish', { jobId: ops.jobId, versionId: nextId })).error).toBe(
      undefined,
    );

    const [kept] = await database.db
      .select({ versionId: assessmentAttempts.assessmentVersionId })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, firstAttempt));
    expect(kept?.versionId).toBe(versionId);
    const [original] = await database.db
      .select({ content: assessmentVersions.content })
      .from(assessmentVersions)
      .where(eq(assessmentVersions.id, versionId));
    expect(original?.content).toMatchObject({ title: QUIZ.title });

    const second = await applicant(ops.jobId);
    const start = await second.call<StartView>('getStart', { target: second.target });
    expect(start.data?.assessment?.title).toBe(renamed.title);
  });
});
