import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentVersions,
  jobSteps,
  jobs,
  newId,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import { jobQuizDraftInput, readJobQuizDraft } from './job-quiz-content.js';
import {
  createJobQuizDraft,
  createJobQuizVersion,
  getJobQuiz,
  publishJobQuiz,
  updateJobQuizDraft,
} from './job-quizzes.js';

// Event writes only need the queue fingerprint. Keeping that seam narrow also
// keeps this database test independent of optional production provider SDKs.
vi.mock('@aptura/ports', async (importOriginal) => {
  const { createHash } = await import('node:crypto');
  return {
    // Keep the real exports (such as PAYOUT_FAILURE_CODES); only the fingerprint is fixed.
    ...(await importOriginal<Record<string, unknown>>()),
    jobFingerprint: (name: string, payload: unknown, ...options: unknown[]) =>
      createHash('sha256')
        .update(JSON.stringify([name, payload, ...options]))
        .digest('hex'),
  };
});

const database = useTestDatabase();

const questions = [1, 2, 3].map((number) => ({
  prompt: `Question ${number}?`,
  options: [
    { text: 'Correct', correct: true },
    { text: 'Wrong', correct: false },
  ],
}));
const draft = { title: 'Claims review quiz', passMark: 70, questions };

async function setup() {
  const ops = await insertUser(database.db, 'ops');
  const jobId = newId();
  await database.db.insert(jobs).values({
    id: jobId,
    title: 'Claims reviewer',
    description: 'Review claims.',
    createdBy: ops.id,
  });
  return { ops, jobId, deps: { db: database.db } };
}

describe('job quiz builder', () => {
  it('creates and edits an incomplete draft, then validates it at publication', async () => {
    const world = await setup();
    const created = await createJobQuizDraft(world.deps, world.ops.id, world.jobId, {
      ...draft,
      questions: [],
    });
    expect((await getJobQuiz(database.db, world.jobId)).quiz?.draft).toMatchObject({
      title: draft.title,
      questions: [],
      publishedAt: null,
    });
    await expect(
      publishJobQuiz(world.deps, world.ops.id, world.jobId, created.versionId),
    ).rejects.toMatchObject({ reason: 'job_quiz_invalid' });

    await updateJobQuizDraft(world.deps, world.ops.id, world.jobId, created.versionId, draft);
    await expect(
      publishJobQuiz(world.deps, world.ops.id, world.jobId, created.versionId),
    ).resolves.toMatchObject({ changed: true });
    expect(
      await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, world.jobId)),
    ).toMatchObject([{ kind: 'assessment', assessmentId: created.assessmentId }]);
  });

  it.each([
    ['too few questions', { ...draft, questions: questions.slice(0, 2) }],
    [
      'too few options',
      {
        ...draft,
        questions: [
          { ...questions[0]!, options: questions[0]!.options.slice(0, 1) },
          ...questions.slice(1),
        ],
      },
    ],
    [
      'no correct option',
      {
        ...draft,
        questions: [
          {
            ...questions[0]!,
            options: questions[0]!.options.map((option) => ({ ...option, correct: false })),
          },
          ...questions.slice(1),
        ],
      },
    ],
    [
      'two correct options',
      {
        ...draft,
        questions: [
          {
            ...questions[0]!,
            options: questions[0]!.options.map((option) => ({ ...option, correct: true })),
          },
          ...questions.slice(1),
        ],
      },
    ],
  ] as const)('refuses publication with %s', async (_label, invalid) => {
    const world = await setup();
    const created = await createJobQuizDraft(world.deps, world.ops.id, world.jobId, {
      ...invalid,
      questions: [...invalid.questions],
    });
    await expect(
      publishJobQuiz(world.deps, world.ops.id, world.jobId, created.versionId),
    ).rejects.toMatchObject({ reason: 'job_quiz_invalid' });
  });

  // Review comment: ops can turn off live scoring at quiz creation (hide_live_scoring).
  it('saves "hold results for review" on the draft, keeps it on edit, and copies it to a new version', async () => {
    const world = await setup();
    const created = await createJobQuizDraft(world.deps, world.ops.id, world.jobId, {
      ...draft,
      holdForReview: true,
    });
    expect((await getJobQuiz(database.db, world.jobId)).quiz?.draft).toMatchObject({
      holdForReview: true,
    });
    // An edit that leaves the setting out keeps it.
    await updateJobQuizDraft(world.deps, world.ops.id, world.jobId, created.versionId, draft);
    expect((await getJobQuiz(database.db, world.jobId)).quiz?.draft?.holdForReview).toBe(true);
    await publishJobQuiz(world.deps, world.ops.id, world.jobId, created.versionId);
    const next = await createJobQuizVersion(
      world.deps,
      world.ops.id,
      world.jobId,
      created.versionId,
    );
    const [copied] = await database.db
      .select({ hold: assessmentVersions.holdResultsForReview })
      .from(assessmentVersions)
      .where(eq(assessmentVersions.id, next.versionId));
    expect(copied?.hold).toBe(true);
  });

  // Compliance C6: a person checks every fail before the expert is told, unless ops turns it off.
  it('holds fails for review by default', async () => {
    const world = await setup();
    await createJobQuizDraft(world.deps, world.ops.id, world.jobId, draft);
    expect((await getJobQuiz(database.db, world.jobId)).quiz?.draft?.holdForReview).toBe(true);
  });

  it('keeps live scoring when ops turns the hold off', async () => {
    const world = await setup();
    await createJobQuizDraft(world.deps, world.ops.id, world.jobId, {
      ...draft,
      holdForReview: false,
    });
    expect((await getJobQuiz(database.db, world.jobId)).quiz?.draft?.holdForReview).toBe(false);
  });

  it('validates the pass mark range at the API boundary', () => {
    expect(jobQuizDraftInput.safeParse({ ...draft, passMark: -1 }).success).toBe(false);
    expect(jobQuizDraftInput.safeParse({ ...draft, passMark: 101 }).success).toBe(false);
    expect(jobQuizDraftInput.safeParse({ ...draft, passMark: 70 }).success).toBe(true);
  });

  it('blocks edits after an attempt starts and copies a new draft version', async () => {
    const world = await setup();
    const created = await createJobQuizDraft(world.deps, world.ops.id, world.jobId, draft);
    await publishJobQuiz(world.deps, world.ops.id, world.jobId, created.versionId);
    const expert = await insertUser(database.db, 'expert');
    const [step] = await database.db.select().from(jobSteps).where(eq(jobSteps.jobId, world.jobId));
    if (step === undefined) throw new Error('Missing quiz step');
    const applicationId = newId();
    const applicationStepId = newId();
    await database.db.insert(applications).values({
      id: applicationId,
      expertId: expert.id,
      jobId: world.jobId,
      status: 'in_assessment',
      submittedAt: new Date(),
    });
    await database.db.insert(applicationSteps).values({
      id: applicationStepId,
      applicationId,
      jobId: world.jobId,
      jobStepId: step.id,
      status: 'available',
    });
    await database.db.insert(assessmentAttempts).values({
      expertId: expert.id,
      assessmentId: created.assessmentId,
      assessmentVersionId: created.versionId,
      applicationId,
      applicationStepId,
      attemptNumber: 1,
      status: 'in_progress',
      awaiting: 'expert',
    });

    await expect(
      updateJobQuizDraft(world.deps, world.ops.id, world.jobId, created.versionId, draft),
    ).rejects.toMatchObject({ reason: 'job_quiz_attempted' });
    const copied = await createJobQuizVersion(
      world.deps,
      world.ops.id,
      world.jobId,
      created.versionId,
    );
    expect(copied.version).toBe(2);
    const [version] = await database.db
      .select()
      .from(assessmentVersions)
      .where(eq(assessmentVersions.id, copied.versionId));
    expect(readJobQuizDraft(version?.content)?.questions).toEqual(questions);
  });
});
