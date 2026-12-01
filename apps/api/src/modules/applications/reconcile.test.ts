import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResults,
  assessmentVersions,
  events,
  expertStepResults,
  jobs,
  newId,
  type Db,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  decidedAt,
  expiresAt,
  makeAssessmentResultExample,
} from '../../../../../packages/db/src/testing/result-examples.js';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { buildJobHandlers } from '../../job-handlers.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { raceErasure } from '../../testing/lock-race.js';
import { voidAndQueueAttempt } from './change.js';

const database = useTestDatabase();
async function deliver(db: Db, attemptId: string) {
  const handle = buildJobHandlers(createTestApp(db).deps)['pipeline.reconcile_attempt'];
  if (handle === undefined) throw new Error('Missing reconcile job');
  await handle({ attemptId }, { jobId: newId(), messageId: newId(), attempt: 1 });
}

function projection(db: Db, expertId: string) {
  return db.select().from(expertStepResults).where(eq(expertStepResults.expertId, expertId));
}

it.each(['in_progress', 'expired'] as const)(
  'V1–V4, V6–V7: keeps the baseline over a %s sitting',
  async (status) => {
    const db = database.db;
    const sample = await makeAssessmentResultExample(db);
    // The shared fixture's historical projection omitted the source application.
    // Normalize it once before checking that a replay makes no further writes.
    await db
      .update(expertStepResults)
      .set({ sourceApplicationId: sample.application.id })
      .where(eq(expertStepResults.id, sample.resultId));
    const before = await projection(db, sample.key.expertId);
    await sample.addAttempt(status);
    await deliver(db, sample.attemptId);
    expect(await projection(db, sample.key.expertId)).toEqual(before);
    expect(await sample.current(new Date(decidedAt.getTime() - 1))).toEqual([]);
    expect(await sample.current()).toMatchObject([
      { score: null, decidedAt, expiresAt, source: { kind: 'baseline', id: sample.baselineId } },
    ]);
    expect(await sample.current(expiresAt)).toEqual([]);
    expect(await assessmentResults.getCurrent(db, { asOf: decidedAt, expertIds: [] })).toEqual([]);
    expect(await sample.pass({ kind: 'baseline', id: sample.baselineId }, expiresAt)).toMatchObject(
      { status: 'expired' },
    );
  },
);

it('V5, V8–V10: reconciles a fail and correction at the original clock, then restores the baseline after void', async () => {
  const db = database.db;
  const sample = await makeAssessmentResultExample(db);
  await sample.addAttempt('graded');
  await db
    .update(assessmentAttempts)
    .set({ passed: false })
    .where(eq(assessmentAttempts.id, sample.attemptId));
  await deliver(db, sample.attemptId);
  const [failed] = await projection(db, sample.key.expertId);
  expect(failed).toMatchObject({
    status: 'failed',
    sourceAttemptId: sample.attemptId,
    sourceBaselineId: null,
    sourceApplicationId: sample.application.id,
    decidedAt,
    expiresAt: null,
    score: 99,
  });
  await deliver(db, sample.attemptId);
  expect(await projection(db, sample.key.expertId)).toEqual([failed]);

  await db
    .update(assessmentAttempts)
    .set({ passed: true })
    .where(eq(assessmentAttempts.id, sample.attemptId));
  expect(await sample.current()).toEqual([]);
  await deliver(db, sample.attemptId);
  expect(await projection(db, sample.key.expertId)).toMatchObject([
    { status: 'passed', decidedAt },
  ]);
  expect(await sample.pass({ kind: 'baseline', id: sample.baselineId }, expiresAt)).toMatchObject({
    status: 'expired',
    expiresAt,
  });

  await db.transaction((tx) => voidAndQueueAttempt(tx, sample.attemptId));
  expect(await sample.current()).toEqual([]);
  await deliver(db, sample.attemptId);
  expect(await projection(db, sample.key.expertId)).toMatchObject([
    {
      sourceBaselineId: sample.baselineId,
      sourceAttemptId: null,
      sourceApplicationId: sample.application.id,
      status: 'passed',
      decidedAt,
      expiresAt,
      score: null,
    },
  ]);
  expect(await sample.pass({ kind: 'attempt', id: sample.attemptId })).toEqual({
    status: 'not_a_pass',
  });
});

it('V8–V10: falls back to the earlier attempt after a void despite reversed deliveries', async () => {
  const db = database.db;
  const sample = await makeAssessmentResultExample(db);
  await sample.addAttempt('graded');
  const [earlier] = await db
    .select()
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, sample.attemptId));
  if (earlier === undefined) throw new Error('Missing earlier attempt');
  const laterId = newId();
  const laterAt = new Date(decidedAt.getTime() + 1_000);
  await db.insert(assessmentAttempts).values({
    id: laterId,
    expertId: earlier.expertId,
    assessmentId: earlier.assessmentId,
    assessmentVersionId: earlier.assessmentVersionId,
    applicationId: earlier.applicationId,
    applicationStepId: earlier.applicationStepId,
    projectId: earlier.projectId,
    attemptNumber: 2,
    status: 'graded',
    startedAt: laterAt,
    submittedAt: laterAt,
    gradedAt: laterAt,
    passed: false,
    finalScore: 0,
  });
  await deliver(db, sample.attemptId);
  expect(await projection(db, sample.key.expertId)).toMatchObject([
    { sourceAttemptId: laterId, status: 'failed', decidedAt: laterAt },
  ]);
  expect(await db.transaction((tx) => voidAndQueueAttempt(tx, laterId))).toBe('voided');
  await deliver(db, sample.attemptId);
  const restored = await projection(db, sample.key.expertId);
  expect(restored).toMatchObject([
    {
      sourceAttemptId: sample.attemptId,
      sourceBaselineId: null,
      score: 99,
      status: 'passed',
      decidedAt,
    },
  ]);
  await deliver(db, laterId);
  expect(await projection(db, sample.key.expertId)).toEqual(restored);
});

it.each(['onboarding', 'ready'] as const)(
  'V11: applies the expiry rule when a late job sees %s',
  async (status) => {
    const db = database.db;
    const [expert, ops] = await Promise.all([makeUser(db, 'expert'), makeUser(db, 'ops')]);
    const project = await makeProject(db, ops.id);
    const job = await makeJob(db, ops.id, project.id);
    const { assessment, version } = await makeAssessment(db, ops.id);
    const requirement = await makeJobStep(db, job.id, 1, 'project_test', assessment.id);
    const application = await makeApplication(db, expert.id, job.id);
    const target = await makeApplicationStep(db, application, requirement.id);
    const attemptId = newId();
    const versionId = newId();
    const expiredDecision = new Date(Date.now() - 2 * 86_400_000);
    await db.insert(assessmentVersions).values({
      id: versionId,
      assessmentId: assessment.id,
      version: 2,
      createdBy: ops.id,
      content: version.content,
      passScore: 70,
      publishedAt: expiredDecision,
      resultValidDays: 1,
    });
    await db.insert(assessmentAttempts).values({
      id: attemptId,
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: versionId,
      applicationStepId: target.id,
      applicationId: application.id,
      attemptNumber: 1,
      status: 'graded',
      submittedAt: expiredDecision,
      startedAt: expiredDecision,
      gradedAt: expiredDecision,
      finalScore: 99,
      passed: true,
    });
    // Simulate the saved step that was valid when it completed.
    await db
      .update(applicationSteps)
      .set({
        status: 'passed',
        score: 99,
        resultAttemptId: attemptId,
        completedAt: expiredDecision,
      })
      .where(eq(applicationSteps.id, target.id));
    await db
      .update(applications)
      .set({ status, submittedAt: expiredDecision })
      .where(eq(applications.id, application.id));
    await deliver(db, attemptId);
    const [step] = await db
      .select()
      .from(applicationSteps)
      .where(eq(applicationSteps.id, target.id));
    if (status === 'ready') {
      expect(step).toMatchObject({
        status: 'passed',
        resultAttemptId: attemptId,
        completedAt: expiredDecision,
      });
    } else {
      expect(step).toMatchObject({ status: 'available', resultAttemptId: null, completedAt: null });
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.subjectId, target.id), eq(events.type, 'step.reopened'))),
      ).toMatchObject([{ payload: { cause: 'attempt_expired', attemptId } }]);
    }
  },
);

it.each(['before', 'after'] as const)(
  'V12: orders erasure %s reconciliation on the expert row',
  async (when) => {
    const sample = await makeAssessmentResultExample(database.db);
    await sample.addAttempt('graded');
    await raceErasure(database, when, sample.key.expertId, (db) => deliver(db, sample.attemptId), {
      writerLock: /select .* from "users" .* for no key update$/i,
    });
    expect(await sample.current()).toEqual([]);
  },
);

it.each(['waived', 'ready'] as const)(
  'updates the live result but preserves a %s step through correction and restoration',
  async (frozen) => {
    const db = database.db;
    const sample = await makeAssessmentResultExample(db);
    const status = frozen === 'waived' ? 'onboarding' : 'ready';
    await sample.addAttempt('graded');
    await db
      .update(applications)
      .set({ status, submittedAt: decidedAt })
      .where(eq(applications.id, sample.application.id));
    await db
      .update(applicationSteps)
      .set(
        frozen === 'waived'
          ? { status: 'waived' }
          : {
              status: 'passed',
              resultAttemptId: sample.attemptId,
              completedAt: decidedAt,
              score: 99,
            },
      )
      .where(eq(applicationSteps.id, sample.step.id));
    const saved = () =>
      db.select().from(applicationSteps).where(eq(applicationSteps.id, sample.step.id));
    const before = await saved();

    await db
      .update(assessmentAttempts)
      .set({ passed: false, finalScore: 2 })
      .where(eq(assessmentAttempts.id, sample.attemptId));
    await deliver(db, sample.attemptId);
    expect(await projection(db, sample.key.expertId)).toMatchObject([
      { status: 'failed', score: 2, decidedAt },
    ]);
    expect(await saved()).toEqual(before);

    await db
      .update(assessmentAttempts)
      .set({ passed: true, finalScore: 99 })
      .where(eq(assessmentAttempts.id, sample.attemptId));
    await deliver(db, sample.attemptId);
    expect(await projection(db, sample.key.expertId)).toMatchObject([
      { status: 'passed', score: 99, decidedAt },
    ]);
    expect(await saved()).toEqual(before);
  },
);

it('uses the project subject for a previously saved standalone decision', async () => {
  const db = database.db;
  const sample = await makeAssessmentResultExample(db);
  const [version] = await db
    .select()
    .from(assessmentVersions)
    .where(eq(assessmentVersions.assessmentId, sample.key.assessmentId));
  const [job] = await db
    .select({ projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.id, sample.application.jobId));
  if (version === undefined || job?.projectId == null) throw new Error('Missing standalone target');
  await db.insert(assessmentAttempts).values({
    id: sample.attemptId,
    expertId: sample.key.expertId,
    assessmentId: sample.key.assessmentId,
    assessmentVersionId: version.id,
    projectId: job.projectId,
    attemptNumber: 1,
    status: 'graded',
    startedAt: decidedAt,
    submittedAt: decidedAt,
    gradedAt: decidedAt,
    finalScore: 99,
    passed: true,
  });
  await deliver(db, sample.attemptId);
  expect(
    await db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, job.projectId), eq(events.type, 'step.completed'))),
  ).toMatchObject([
    {
      subjectType: 'project',
      payload: {
        applicationId: null,
        projectId: job.projectId,
        attemptId: sample.attemptId,
        stepKind: 'project_test',
      },
    },
  ]);
  await db.transaction((tx) => voidAndQueueAttempt(tx, sample.attemptId));
  await deliver(db, sample.attemptId);
  await deliver(db, sample.attemptId);
  expect(
    await db
      .select()
      .from(events)
      .where(and(eq(events.subjectId, job.projectId), eq(events.type, 'step.reopened'))),
  ).toMatchObject([
    {
      subjectType: 'project',
      payload: {
        attemptId: sample.attemptId,
        stepKind: 'project_test',
        cause: 'attempt_voided',
      },
    },
  ]);
});
