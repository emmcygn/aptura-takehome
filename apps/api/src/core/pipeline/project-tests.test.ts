import {
  assessmentAttempts,
  assessmentResultBaselines,
  expertStepResults,
  newId,
  projectTestRequirements,
} from '@aptura/db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  makeAssessment,
  makeProject,
  makeUser,
} from '../../../../../packages/db/src/testing/fixtures.js';
import { useTestDatabase } from '../../testing/database.js';
import { readMissingProjectTests, readProjectTestStates } from './consent.js';

const database = useTestDatabase();
const at = (hour: number) => new Date(Date.UTC(2026, 10, 1, hour));

/** A project that requires one test, which is not a step on any application. */
async function makeWorld() {
  const { db } = database;
  const ops = await makeUser(db, 'ops');
  const expert = await makeUser(db, 'expert');
  const project = await makeProject(db, ops.id);
  const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: null });
  await db
    .insert(projectTestRequirements)
    .values({ projectId: project.id, assessmentId: assessment.id, createdBy: ops.id });
  const key = { expertId: expert.id, assessmentId: assessment.id, kind: 'project_test' as const };
  let attemptNumber = 0;

  /** Adds a decided attempt. Its queued job has not run, so the saved result is unchanged. */
  const decide = async (passed: boolean, hour: number) => {
    const id = newId();
    attemptNumber += 1;
    await db.insert(assessmentAttempts).values({
      id,
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      projectId: project.id,
      attemptNumber,
      status: 'graded',
      startedAt: at(hour),
      submittedAt: at(hour),
      gradedAt: at(hour),
      passed,
      finalScore: passed ? 90 : 40,
    });
    return id;
  };
  /** Saves the result as the reconcile job would for this attempt. */
  const save = async (sourceAttemptId: string, passed: boolean, hour: number) => {
    const values = {
      sourceAttemptId,
      status: passed ? ('passed' as const) : ('failed' as const),
      score: passed ? 90 : 40,
      decidedAt: at(hour),
    };
    await db
      .insert(expertStepResults)
      .values({ ...key, ...values })
      .onConflictDoUpdate({
        target: [
          expertStepResults.expertId,
          expertStepResults.kind,
          expertStepResults.assessmentId,
        ],
        set: values,
      });
  };
  const voidAttempt = (id: string) =>
    db.update(assessmentAttempts).set({ status: 'voided' }).where(eq(assessmentAttempts.id, id));
  const input = { expertId: expert.id, projectId: project.id, applicationId: null };
  const check = async (clock?: string) => {
    const states = await readProjectTestStates(db, { ...input, clock });
    const missing = await readMissingProjectTests(db, { ...input, clock });
    // Only a passed test counts. Missing and updating tests both stop a decision.
    expect(missing).toEqual(
      states.filter(({ state }) => state !== 'passed').map(({ assessmentId }) => assessmentId),
    );
    expect(states.map(({ assessmentId }) => assessmentId)).toEqual([assessment.id]);
    return states[0]?.state;
  };
  return { db, key, assessment, decide, save, voidAttempt, check };
}

it('counts a pass only when the newest decision and the saved result agree', async () => {
  const { decide, save, check } = await makeWorld();
  expect(await check()).toBe('missing');
  const pass = await decide(true, 1);
  expect(await check()).toBe('updating');
  await save(pass, true, 1);
  expect(await check()).toBe('passed');
});

it('does not count an old saved pass after a newer fail', async () => {
  const { decide, save, check } = await makeWorld();
  await save(await decide(true, 1), true, 1);
  const fail = await decide(false, 2);
  expect(await check()).toBe('updating');
  await save(fail, false, 2);
  expect(await check()).toBe('missing');
});

it('waits for the saved result when a newer pass replaces a saved fail', async () => {
  const { decide, save, check } = await makeWorld();
  await save(await decide(false, 1), false, 1);
  expect(await check()).toBe('missing');
  const pass = await decide(true, 2);
  expect(await check()).toBe('updating');
  await save(pass, true, 2);
  expect(await check()).toBe('passed');
});

it('does not count a pass that was corrected to a fail', async () => {
  const { db, decide, save, check } = await makeWorld();
  const pass = await decide(true, 1);
  await save(pass, true, 1);
  await db
    .update(assessmentAttempts)
    .set({ passed: false, finalScore: 40 })
    .where(eq(assessmentAttempts.id, pass));
  expect(await check()).toBe('missing');
});

it('waits when a void falls back to an older pass', async () => {
  const { decide, save, voidAttempt, check } = await makeWorld();
  const older = await decide(true, 1);
  const newer = await decide(true, 2);
  await save(newer, true, 2);
  await voidAttempt(newer);
  expect(await check()).toBe('updating');
  await save(older, true, 1);
  expect(await check()).toBe('passed');
});

it('does not count a voided pass with nothing to fall back to', async () => {
  const { decide, save, voidAttempt, check } = await makeWorld();
  const pass = await decide(true, 1);
  await save(pass, true, 1);
  await voidAttempt(pass);
  expect(await check()).toBe('missing');
});

it('counts a pass until the exact time it expires, using the given clock', async () => {
  const { db, key, check } = await makeWorld();
  const decidedAt = at(1);
  const expiresAt = at(3);
  const [baseline] = await db
    .insert(assessmentResultBaselines)
    .values({ ...key, id: newId(), status: 'passed', decidedAt, expiresAt, updatedAt: decidedAt })
    .returning();
  if (baseline === undefined) throw new Error('missing baseline');
  await db.insert(expertStepResults).values({
    ...key,
    sourceBaselineId: baseline.id,
    status: 'passed',
    decidedAt,
    expiresAt,
  });
  expect(await check('2026-11-01T02:59:59.999000Z')).toBe('passed');
  expect(await check('2026-11-01T03:00:00.000000Z')).toBe('missing');
});
