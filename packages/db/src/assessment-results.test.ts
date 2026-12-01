import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { voidAssessmentAttempt } from './assessment-attempts.js';
import {
  assessmentResults,
  rankedAssessmentResultsSql,
  readAssessmentResultCandidate,
} from './assessment-results.js';
import { createDb } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import {
  assessmentAttempts,
  assessmentResultBaselines,
  assessmentVersions,
  expertStepResults,
} from './schema/index.js';
import { makeAssessment, makeProject, makeUser, rejectionOf } from './testing/fixtures.js';
import { decidedAt, expiresAt, makeAssessmentResultExample } from './testing/result-examples.js';

const db = createDb(inject('databaseUrl'));
afterAll(() => db.$client.end());
describe('assessment result examples', () => {
  it('V1–V4: keeps nullable scores and source dates, filters future and exactly expired decisions and empty scopes', async () => {
    const { resultId, baselineId, current, pass } = await makeAssessmentResultExample(db);
    expect(await current()).toMatchObject([
      { resultId, score: null, source: { kind: 'baseline', id: baselineId } },
    ]);
    expect(await current(new Date(decidedAt.getTime() - 1))).toEqual([]);
    expect(await current(expiresAt)).toEqual([]);
    expect(await pass({ kind: 'baseline', id: baselineId }, expiresAt)).toEqual({
      status: 'expired',
      decidedAt,
      expiresAt,
    });
    expect(await assessmentResults.getCurrent(db, { asOf: decidedAt, expertIds: [] })).toEqual([]);
  });

  it('V5–V7: includes failures and ignores open and undecided expired attempts', async () => {
    const open = await makeAssessmentResultExample(db);
    await open.addAttempt('in_progress');
    expect(await open.candidate()).toMatchObject({
      source: { kind: 'baseline', id: open.baselineId },
    });
    const expired = await makeAssessmentResultExample(db);
    await expired.addAttempt('expired');
    expect(await expired.candidate()).toMatchObject({
      source: { kind: 'baseline', id: expired.baselineId },
    });
    const failed = await makeAssessmentResultExample(db);
    await failed.addAttempt('graded');
    await db
      .update(assessmentAttempts)
      .set({ passed: false })
      .where(eq(assessmentAttempts.id, failed.attemptId));
    await db
      .update(expertStepResults)
      .set({
        sourceBaselineId: null,
        sourceAttemptId: failed.attemptId,
        status: 'failed',
        score: 99,
        expiresAt: null,
      })
      .where(eq(expertStepResults.id, failed.resultId));
    expect(await failed.current()).toMatchObject([{ status: 'failed' }]);
    expect(await failed.pass({ kind: 'attempt', id: failed.attemptId })).toEqual({
      status: 'not_a_pass',
    });
  });

  it('V8–V10: fails closed on a delayed correction or void, then reads the restored baseline', async () => {
    const {
      attemptId,
      baselineId,
      resultId,
      current,
      pass,
      candidate,
      projectAttempt,
      projectBaseline,
      addAttempt,
    } = await makeAssessmentResultExample(db);
    await addAttempt('graded');
    await db
      .update(expertStepResults)
      .set({ expiresAt: null })
      .where(eq(expertStepResults.id, resultId));
    await projectAttempt();
    expect(await current()).toMatchObject([{ source: { kind: 'attempt', id: attemptId } }]);
    await db
      .update(assessmentAttempts)
      .set({ passed: false })
      .where(eq(assessmentAttempts.id, attemptId));
    expect(await current()).toEqual([]);
    await db
      .update(assessmentAttempts)
      .set({ passed: true })
      .where(eq(assessmentAttempts.id, attemptId));
    expect(await current()).toHaveLength(1);
    expect(await db.transaction((tx) => voidAssessmentAttempt(tx, attemptId))).toBe('voided');
    expect(await current()).toEqual([]);
    expect(await pass({ kind: 'attempt', id: attemptId })).toEqual({ status: 'not_a_pass' });
    expect(await candidate()).toMatchObject({ source: { kind: 'baseline', id: baselineId } });
    await projectBaseline();
    await db.update(expertStepResults).set({ expiresAt }).where(eq(expertStepResults.id, resultId));
    expect(await current()).toMatchObject([{ source: { kind: 'baseline', id: baselineId } }]);
    expect(await pass({ kind: 'baseline', id: baselineId }, expiresAt)).toMatchObject({
      status: 'expired',
    });
  });

  it('V11 reader: excludes an expired projection and retains the saved decision', async () => {
    const { resultId, current } = await makeAssessmentResultExample(db);
    expect(await current()).toHaveLength(1);
    expect(await current(expiresAt)).toEqual([]);
    expect(
      await db.select().from(expertStepResults).where(eq(expertStepResults.id, resultId)),
    ).toMatchObject([{ status: 'passed', decidedAt, expiresAt }]);
  });

  it('V12: excludes erased experts and leaves retained sources inaccessible through these readers', async () => {
    const { key, baselineId, current, pass } = await makeAssessmentResultExample(db);
    await db.transaction((tx) => eraseExpertPersonalData(tx, key.expertId, { actorUserId: null }));
    expect(await current()).toEqual([]);
    expect(await pass({ kind: 'baseline', id: baselineId })).toEqual({ status: 'missing' });
    expect(
      await rejectionOf(
        db.insert(assessmentResultBaselines).values({
          ...key,
          kind: 'assessment',
          status: 'passed',
          decidedAt,
          updatedAt: decidedAt,
        }),
      ),
    ).toMatchObject({ constraint: 'expert_personal_data_erased' });
  });
});

it('keeps both kinds in the reader and ranks the latest decision once per assessment', async () => {
  const { key, current, baselineId, resultId } = await makeAssessmentResultExample(db);
  const ordinaryBaselineId = newId();
  const ordinary = {
    ...key,
    kind: 'assessment' as const,
    status: 'failed' as const,
    decidedAt,
    updatedAt: decidedAt,
  };
  // Insert the tied projections in the opposite order from the expected result.
  await db.delete(expertStepResults).where(eq(expertStepResults.id, resultId));
  await db.insert(assessmentResultBaselines).values({ ...ordinary, id: ordinaryBaselineId });
  await db.insert(expertStepResults).values({ ...ordinary, sourceBaselineId: ordinaryBaselineId });
  await db.insert(expertStepResults).values({
    ...key,
    id: resultId,
    sourceBaselineId: baselineId,
    status: 'passed',
    decidedAt,
    expiresAt,
  });
  expect(await current()).toMatchObject([{ kind: 'project_test' }, { kind: 'assessment' }]);
  const rank = (asOf: Date) =>
    db.execute<{ kind: string; status: string }>(
      rankedAssessmentResultsSql({
        asOf,
        expertIds: [key.expertId],
        assessmentIds: [key.assessmentId],
      }),
    );
  expect([...(await rank(decidedAt))]).toMatchObject([{ kind: 'project_test', status: 'passed' }]);
  expect([...(await rank(expiresAt))]).toMatchObject([{ kind: 'assessment', status: 'failed' }]);
});

it('looks up an older decision by attempt and permits projection deletion after the last source is voided', async () => {
  const expert = await makeUser(db, 'expert');
  const ops = await makeUser(db, 'ops');
  const project = await makeProject(db, ops.id);
  const { assessment, version } = await makeAssessment(db, ops.id, { publish: false });
  await db
    .update(assessmentVersions)
    .set({ publishedAt: decidedAt, resultValidDays: 1 })
    .where(eq(assessmentVersions.id, version.id));
  const key = { expertId: expert.id, assessmentId: assessment.id, kind: 'project_test' as const };
  const [first, second] = await db
    .insert(assessmentAttempts)
    .values(
      [1, 2].map((attemptNumber) => ({
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        projectId: project.id,
        attemptNumber,
        status: 'expired' as const,
        passed: true,
        gradedAt: new Date(decidedAt.getTime() + attemptNumber - 1),
      })),
    )
    .returning();
  const [projection] = await db
    .insert(expertStepResults)
    .values({
      ...key,
      sourceAttemptId: second!.id,
      status: 'passed',
      decidedAt: second!.gradedAt!,
      expiresAt: new Date(expiresAt.getTime() + 1),
    })
    .returning();
  const pass = (id: string, asOf: Date) =>
    assessmentResults.getPassState(db, {
      ...key,
      stepKind: key.kind,
      source: { kind: 'attempt', id },
      asOf,
    });
  expect(await pass(first!.id, expiresAt)).toEqual({ status: 'expired', decidedAt, expiresAt });
  expect(await pass(second!.id, expiresAt)).toMatchObject({ status: 'current' });

  expect(await db.transaction((tx) => voidAssessmentAttempt(tx, second!.id))).toBe('voided');
  expect(await readAssessmentResultCandidate(db, key)).toMatchObject({
    source: { kind: 'attempt', id: first!.id },
    expiresAt: '2026-12-03T10:00:00.100000Z',
  });
  expect(await db.transaction((tx) => voidAssessmentAttempt(tx, first!.id))).toBe('voided');
  expect(await readAssessmentResultCandidate(db, key)).toBeNull();
  expect(
    await assessmentResults.getCurrent(db, { asOf: expiresAt, expertIds: [expert.id] }),
  ).toEqual([]);
  expect(
    await db
      .delete(expertStepResults)
      .where(eq(expertStepResults.id, projection!.id))
      .returning({ id: expertStepResults.id }),
  ).toEqual([{ id: projection!.id }]);
  expect(await pass(first!.id, expiresAt)).toEqual({ status: 'not_a_pass' });
});

it('locks the first decision instant and can retain its exact source on a carried step', async () => {
  const { baselineId, step, attemptId, addAttempt } = await makeAssessmentResultExample(db);
  await addAttempt('graded');
  expect(
    await rejectionOf(
      db
        .update(assessmentAttempts)
        .set({ gradedAt: expiresAt })
        .where(eq(assessmentAttempts.id, attemptId)),
    ),
  ).toMatchObject({ constraint: 'assessment_attempts_decision' });
  expect(
    await rejectionOf(
      db
        .update(assessmentAttempts)
        .set({ startedAt: expiresAt })
        .where(eq(assessmentAttempts.id, attemptId)),
    ),
  ).toMatchObject({ constraint: 'assessment_attempts_identity' });
  await db.execute(sql`UPDATE public.application_steps
    SET status = 'passed', carried_over = true, result_baseline_id = ${baselineId}
    WHERE id = ${step.id}`);
  expect(
    await rejectionOf(
      db.delete(assessmentResultBaselines).where(eq(assessmentResultBaselines.id, baselineId)),
    ),
  ).toMatchObject({ constraint: 'assessment_result_baselines_append_only' });
});
