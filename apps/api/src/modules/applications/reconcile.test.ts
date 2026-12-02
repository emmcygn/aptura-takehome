import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResults,
  assessmentResultBaselines,
  assessments,
  assessmentVersions,
  events,
  expertStepResults,
  jobs,
  jobSteps,
  newId,
  type Db,
} from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../../../../../packages/db/src/schema/index.js';
import { expect, it, vi } from 'vitest';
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
import { lockRace, raceErasure } from '../../testing/lock-race.js';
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

async function orderedApplication() {
  const db = database.db;
  const expert = await makeUser(db, 'expert');
  const ops = await makeUser(db, 'ops');
  const job = await makeJob(db, ops.id);
  const application = await makeApplication(db, expert.id, job.id);
  const now = new Date();
  await db
    .update(applications)
    .set({ status: 'submitted', submittedAt: now })
    .where(eq(applications.id, application.id));

  async function addStep(position: number, kind: 'quiz' | 'written' | 'video_interview') {
    const [assessment] = await db
      .insert(assessments)
      .values({
        title: kind,
        kind,
        status: 'active',
        createdBy: ops.id,
      })
      .returning();
    if (!assessment) throw new Error('Missing assessment');
    const [version] = await db
      .insert(assessmentVersions)
      .values({
        assessmentId: assessment.id,
        version: 1,
        createdBy: ops.id,
        publishedAt: now,
        content: { questions: [] },
        passScore: 70,
        maxAttempts: 3,
        resultValidDays: 1,
      })
      .returning();
    if (!version) throw new Error('Missing version');
    const requirement = await makeJobStep(db, job.id, position, 'assessment', assessment.id);
    const step = await makeApplicationStep(db, application, requirement.id);
    const read = async () =>
      (await db.select().from(applicationSteps).where(eq(applicationSteps.id, step.id)))[0];
    const history = () => db.select().from(events).where(eq(events.subjectId, step.id));
    const addAttempt = async ({
      passed = true,
      number = 1,
      at = now,
      sitting = true,
      open = false,
    } = {}) => {
      const id = newId();
      const source = sitting
        ? { applicationId: application.id, applicationStepId: step.id }
        : await sourceStep(assessment.id);
      await db.insert(assessmentAttempts).values({
        id,
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        ...source,
        attemptNumber: number,
        startedAt: at,
        ...(open
          ? { status: 'in_progress' as const }
          : {
              status: 'graded' as const,
              passed,
              finalScore: passed ? 90 : 30,
              submittedAt: at,
              gradedAt: at,
            }),
      });
      return id;
    };
    const baseline = async (expired = false) => {
      const id = newId();
      await db.insert(assessmentResultBaselines).values({
        id,
        expertId: expert.id,
        kind: 'assessment',
        assessmentId: assessment.id,
        status: 'passed',
        score: 92,
        decidedAt: new Date(now.getTime() - 3_600_000),
        updatedAt: now,
        expiresAt: expired ? new Date(now.getTime() - 1_000) : null,
      });
      return id;
    };
    return { step, assessment, version, addAttempt, baseline, read, history };
  }

  async function sourceStep(assessmentId: string) {
    const sourceJob = await makeJob(db, ops.id);
    const sourceApp = await makeApplication(db, expert.id, sourceJob.id);
    const requirement = await makeJobStep(db, sourceJob.id, 1, 'assessment', assessmentId);
    const source = await makeApplicationStep(db, sourceApp, requirement.id);
    return { applicationId: sourceApp.id, applicationStepId: source.id };
  }

  const fourth = await addStep(4, 'quiz');
  const third = await addStep(3, 'written');
  const second = await addStep(2, 'video_interview');
  const first = await addStep(1, 'quiz');
  return { db, expert, ops, first, second, third, fourth, now };
}

it.each(['attempt', 'baseline'] as const)(
  'opens the next step after saving a carried %s through the handler',
  async (source) => {
    const { db, first, second, third, fourth } = await orderedApplication();
    const sourceId =
      source === 'attempt' ? await second.addAttempt({ sitting: false }) : await second.baseline();
    const attemptId = await first.addAttempt();
    await deliver(db, attemptId);
    expect(await first.read()).toMatchObject({ status: 'passed', resultAttemptId: attemptId });
    expect(await second.read()).toMatchObject({
      status: 'passed',
      carriedOver: true,
      resultAttemptId: source === 'attempt' ? sourceId : null,
      resultBaselineId: source === 'baseline' ? sourceId : null,
    });
    expect(await third.read()).toMatchObject({ status: 'available' });
    expect(await fourth.read()).toMatchObject({ status: 'locked' });
    for (const id of source === 'attempt'
      ? [sourceId, attemptId, sourceId]
      : [attemptId, attemptId]) {
      await deliver(db, id);
    }
    expect(await second.history()).toMatchObject([
      {
        type: 'step.completed',
        payload: {
          assessmentId: second.assessment.id,
          assessmentKind: 'video_interview',
          carriedOver: true,
          cause: 'decision',
        },
      },
    ]);
  },
);

it('reconciles two consecutive carried passes in position order', async () => {
  const { db, first, second, third, fourth } = await orderedApplication();
  const baselineId = await second.baseline();
  const sourceId = await third.addAttempt({ sitting: false });
  await deliver(db, sourceId);
  expect(await third.read()).toMatchObject({ status: 'locked' });
  await deliver(db, await first.addAttempt());
  expect(await second.read()).toMatchObject({ status: 'passed', resultBaselineId: baselineId });
  expect(await third.read()).toMatchObject({
    status: 'passed',
    resultAttemptId: sourceId,
    carriedOver: true,
  });
  expect(await fourth.read()).toMatchObject({ status: 'available' });
});

it('leaves the step after an expired carried pass locked', async () => {
  const { db, first, second, third } = await orderedApplication();
  await second.baseline(true);
  await third.baseline();
  await deliver(db, await first.addAttempt());
  expect(await second.read()).toMatchObject({ status: 'available', resultBaselineId: null });
  expect(await third.read()).toMatchObject({ status: 'locked' });
  expect(await second.history()).toEqual([]);
  expect(await third.history()).toEqual([]);
});

it.each([false, true])(
  'restores a sitting decided while locked after its prerequisite is re-earned (previously reported=%s)',
  async (previouslyReported) => {
    const { db, first, second, third, now } = await orderedApplication();
    const old = new Date(now.getTime() - 2 * 86_400_000);
    const earlier = await first.addAttempt({ at: old });
    const sitting = await second.addAttempt({ open: !previouslyReported });
    await db
      .update(applicationSteps)
      .set({ status: 'passed', completedAt: old, resultAttemptId: earlier })
      .where(eq(applicationSteps.id, first.step.id));
    if (previouslyReported) {
      // Record a genuine completion while the prerequisite is still valid.
      const fresh = await first.addAttempt({ number: 2, at: now });
      await deliver(db, fresh);
      await db.transaction((tx) => voidAndQueueAttempt(tx, fresh));
    } else {
      await db
        .update(applicationSteps)
        .set({ status: 'in_progress', startedAt: now })
        .where(eq(applicationSteps.id, second.step.id));
    }
    // The saved prerequisite looks passed, but its source has expired. The job
    // relocks the sitting, then advancing the application reopens the
    // prerequisite.
    await deliver(db, sitting);
    expect(await first.read()).toMatchObject({ status: 'available', resultAttemptId: null });
    expect(await second.read()).toMatchObject({ status: 'locked' });
    if (!previouslyReported) {
      await db
        .update(assessmentAttempts)
        .set({
          status: 'graded',
          submittedAt: now,
          gradedAt: now,
          passed: true,
          finalScore: 90,
        })
        .where(eq(assessmentAttempts.id, sitting));
    }
    await deliver(db, sitting);
    expect(await second.read()).toMatchObject({ status: 'locked' });
    expect(await third.read()).toMatchObject({ status: 'locked' });
    const replacement = await first.addAttempt({ number: 3 });
    await deliver(db, replacement);
    await deliver(db, earlier);
    await deliver(db, sitting);
    await deliver(db, replacement);
    expect(await second.read()).toMatchObject({
      status: 'passed',
      resultAttemptId: sitting,
      carriedOver: false,
    });
    expect(await third.read()).toMatchObject({ status: 'available' });
    expect(await second.history()).toMatchObject([
      { type: 'step.completed', payload: { attemptId: sitting } },
    ]);
  },
);

async function expiringPrerequisite(
  db: Db,
  first: Awaited<ReturnType<typeof orderedApplication>>['first'],
) {
  // Raw queries return dates as text, so read the database clock as a number.
  const [clock] = await db.execute<{ now: number }>(
    sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
  );
  if (clock === undefined) throw new Error('Missing fixture clock');
  const expires = new Date(clock.now + 6_000);
  const id = await first.addAttempt({ at: new Date(expires.getTime() - 86_400_000) });
  const waitForExpiry = () =>
    vi.waitFor(
      async () => {
        const [row] = await db.execute<{ expired: boolean }>(
          sql`SELECT clock_timestamp() >= ${expires.toISOString()}::timestamptz AS expired`,
        );
        expect(row?.expired).toBe(true);
      },
      { timeout: 10_000, interval: 100 },
    );
  return { id, waitForExpiry };
}

it('records a void once when a completed step must wait for its prerequisite again', async () => {
  const { db, first, second } = await orderedApplication();
  const sitting = await second.addAttempt();
  const prerequisite = await expiringPrerequisite(db, first);
  await deliver(db, prerequisite.id);
  expect(await second.read()).toMatchObject({ status: 'passed', resultAttemptId: sitting });

  await prerequisite.waitForExpiry();
  await db.transaction((tx) => voidAndQueueAttempt(tx, sitting));
  await deliver(db, sitting);
  expect(await second.read()).toMatchObject({ status: 'locked' });

  const reearned = await first.addAttempt({ number: 2, at: new Date() });
  for (const id of [reearned, sitting, prerequisite.id, reearned]) await deliver(db, id);
  expect(await second.read()).toMatchObject({ status: 'available' });
  expect(await second.history()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'step.completed',
        payload: expect.objectContaining({ attemptId: sitting }),
      }),
      expect.objectContaining({
        type: 'step.reopened',
        payload: expect.objectContaining({ attemptId: sitting, cause: 'attempt_voided' }),
      }),
    ]),
  );
  expect(await second.history()).toHaveLength(2);
});

it('completes a carried pass again after a recorded reopen and prerequisite relock', async () => {
  const { db, first, second, now } = await orderedApplication();
  const pass = await second.addAttempt({ sitting: false, at: new Date(now.getTime() - 60_000) });
  const prerequisite = await expiringPrerequisite(db, first);
  await deliver(db, prerequisite.id);
  expect(await second.read()).toMatchObject({
    status: 'passed',
    carriedOver: true,
    resultAttemptId: pass,
  });

  const fail = await second.addAttempt({ sitting: false, passed: false, number: 2 });
  await deliver(db, fail);
  expect(await second.read()).toMatchObject({ status: 'available' });
  await prerequisite.waitForExpiry();
  await deliver(db, prerequisite.id);
  expect(await second.read()).toMatchObject({ status: 'locked' });
  await db.transaction((tx) => voidAndQueueAttempt(tx, fail));
  await deliver(db, fail);
  expect(await second.read()).toMatchObject({ status: 'locked' });

  const reearned = await first.addAttempt({ number: 2, at: new Date() });
  for (const id of [reearned, fail, pass, prerequisite.id, reearned, pass]) await deliver(db, id);
  expect(await second.read()).toMatchObject({
    status: 'passed',
    carriedOver: true,
    resultAttemptId: pass,
  });
  const history = await second.history();
  expect(history.filter(({ type }) => type === 'step.reopened')).toMatchObject([
    { payload: { attemptId: pass, cause: 'carried_result_ended' } },
  ]);
  expect(history.filter(({ type }) => type === 'step.completed')).toMatchObject([
    { payload: { attemptId: pass, carriedOver: true } },
    { payload: { attemptId: pass, carriedOver: true } },
  ]);
  expect(history).toHaveLength(3);
});

it('reconciles an open application without waiting on unrelated closed steps for the same test', async () => {
  const { db, expert, ops, first } = await orderedApplication();
  const sittingReads: unknown[][] = [];
  const traced = drizzle(db.$client, {
    schema,
    logger: {
      logQuery(query, params) {
        if (
          query.startsWith('select') &&
          query.includes('from "assessment_attempts" inner join "assessment_versions"') &&
          query.includes('where ("assessment_attempts"."application_step_id" =')
        )
          sittingReads.push(params);
      },
    },
  });
  const trigger = await first.addAttempt();
  await deliver(traced, trigger);
  sittingReads.length = 0;
  await deliver(traced, trigger);
  const openApplicationReads = sittingReads.slice();
  expect(openApplicationReads.length).toBeGreaterThan(0);
  sittingReads.length = 0;

  const closedIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const job = await makeJob(db, ops.id);
    const requirement = await makeJobStep(db, job.id, 1, 'assessment', first.assessment.id);
    const closed = await makeApplication(db, expert.id, job.id);
    closedIds.push((await makeApplicationStep(db, closed, requirement.id)).id);
    await db
      .update(applications)
      .set({ status: 'withdrawn', withdrawnAt: new Date() })
      .where(eq(applications.id, closed.id));
  }
  let delivered = false;
  let work: Promise<void> | undefined;
  try {
    await db.transaction(async (tx) => {
      await tx
        .select({ id: applicationSteps.id })
        .from(applicationSteps)
        .where(inArray(applicationSteps.id, closedIds))
        .for('update');
      work = deliver(traced, trigger).then(() => {
        delivered = true;
      });
      void work.catch(() => {});
      await vi.waitFor(() => expect(delivered).toBe(true), { timeout: 5_000 });
    });
  } finally {
    await work;
  }
  expect(sittingReads).toEqual(openApplicationReads);
  expect(await first.read()).toMatchObject({ status: 'passed', resultAttemptId: trigger });
});

it('does not report a failed step as reopened when a new sitting is already in progress', async () => {
  const { db, first } = await orderedApplication();
  const failed = await first.addAttempt({ passed: false });
  await deliver(db, failed);
  const retake = await first.addAttempt({ number: 2, open: true });
  await deliver(db, retake);
  await deliver(db, failed);
  expect(await first.read()).toMatchObject({ status: 'in_progress' });
  expect(await first.history()).toMatchObject([
    { type: 'step.completed', payload: { attemptId: failed, passed: false } },
  ]);
});

it.each(['attempt', 'baseline'] as const)(
  'locks the later carried %s before saving any step',
  async (source) => {
    const { first, second } = await orderedApplication();
    const id =
      source === 'attempt' ? await second.addAttempt({ sitting: false }) : await second.baseline();
    const table = source === 'attempt' ? assessmentAttempts : assessmentResultBaselines;
    const trigger = await first.addAttempt();
    await lockRace(database, {
      first: (db) =>
        db.transaction(async (tx) => {
          await tx.select({ id: table.id }).from(table).where(eq(table.id, id)).for('update');
        }),
      second: (db) => deliver(db, trigger),
      waitsOn: new RegExp(
        `select .* from "${source === 'attempt' ? 'assessment_attempts' : 'assessment_result_baselines'}" .* for key share$`,
        'i',
      ),
    });
    expect(await second.read()).toMatchObject({ status: 'passed' });
  },
);

it('uses the requirement order committed while the reconcile job was waiting', async () => {
  const { first, second, third } = await orderedApplication();
  const trigger = await first.addAttempt();
  await second.baseline();
  await lockRace(database, {
    first: (db) =>
      db.transaction(async (tx) => {
        await tx
          .update(jobSteps)
          .set({ position: 5 })
          .where(eq(jobSteps.id, second.step.jobStepId));
      }),
    second: (db) => deliver(db, trigger),
    waitsOn: /select .* from "job_steps" .* for share$/i,
  });
  expect(await third.read()).toMatchObject({ status: 'available' });
  expect(await second.read()).toMatchObject({ status: 'locked' });
});

it('locks the version of a later carried attempt before saving any step', async () => {
  const { first, second } = await orderedApplication();
  await second.addAttempt({ sitting: false });
  const trigger = await first.addAttempt();
  await lockRace(database, {
    first: (db) =>
      db.transaction(async (tx) => {
        await tx
          .select({ id: assessmentVersions.id })
          .from(assessmentVersions)
          .where(eq(assessmentVersions.id, second.version.id))
          .for('update');
      }),
    second: (db) => deliver(db, trigger),
    waitsOn: /select .* from "assessment_versions" .* for key share$/i,
  });
  expect(await second.read()).toMatchObject({ status: 'passed' });
});

it('uses the earlier step’s own current pass when the same assessment has a newer fail elsewhere', async () => {
  const { db, expert, first, second, now } = await orderedApplication();
  const own = await first.addAttempt({ at: new Date(now.getTime() - 60_000) });
  const other = await first.addAttempt({ number: 2, passed: false, sitting: false });
  await deliver(db, other);
  await deliver(db, own);
  expect(await first.read()).toMatchObject({ status: 'passed', resultAttemptId: own });
  expect(await second.read()).toMatchObject({ status: 'available' });
  const app = createTestApp(db);
  try {
    const access = await db.transaction((tx) =>
      app.deps.seams.assessmentAccess.assertCanStart(tx, {
        expertId: expert.id,
        target: { kind: 'application_step', applicationStepId: second.step.id },
        asOf: now,
      }),
    );
    expect(access).toMatchObject({ ok: true });
  } finally {
    await app.app.close();
  }
});
