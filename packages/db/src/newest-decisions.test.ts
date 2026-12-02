import { eq, sql } from 'drizzle-orm';
import { afterAll, expect, inject, it } from 'vitest';
import {
  readAssessmentResultCandidate,
  readNewestAssessmentDecisions,
} from './assessment-results.js';
import { createDb } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import {
  assessmentAttempts,
  assessmentResultBaselines,
  assessmentVersions,
} from './schema/index.js';
import { makeApplicationStep, makeAssessment, makeJobStep, makeUser } from './testing/fixtures.js';
import { decidedAt, makeAssessmentResultExample } from './testing/result-examples.js';

const db = createDb(inject('databaseUrl'));
afterAll(() => db.$client.end());

it.each([-1, 0, 1])(
  'compares kinds at a difference of %s microseconds after resolving attempts and baselines',
  async (difference) => {
    const example = await makeAssessmentResultExample(db);
    const { key, attemptId } = example;
    const { expertId, assessmentId } = key;
    await example.addAttempt('graded');
    expect(await example.candidate()).toMatchObject({ source: { kind: 'attempt', id: attemptId } });
    const read = () =>
      readNewestAssessmentDecisions(db, { expertIds: [expertId], assessmentIds: [assessmentId] });
    expect(await read()).toMatchObject([{ source: { id: attemptId }, savedResultId: null }]);

    // A higher attempt number wins within the kind, even with an earlier grade.
    const earlier = new Date(decidedAt.getTime() - 1);
    const [attempt] = await db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    if (!attempt) throw new Error('Missing fixture attempt');
    await db.insert(assessmentAttempts).values({
      ...attempt,
      id: newId(),
      attemptNumber: 2,
      gradedAt: earlier,
      startedAt: earlier,
      submittedAt: earlier,
      endedAt: earlier,
    });
    const project = await example.candidate();
    expect(project?.source).toEqual({ kind: 'baseline', id: example.baselineId });

    const instant = sql`${decidedAt.toISOString()}::timestamptz + ${difference} * interval '1 microsecond'`;
    await db.insert(assessmentResultBaselines).values({
      expertId,
      assessmentId,
      kind: 'assessment',
      status: 'passed',
      score: 80,
      decidedAt: instant,
      updatedAt: instant,
      expiresAt: sql`${instant} + interval '1 microsecond'`,
    });
    const assessment = await readAssessmentResultCandidate(db, { ...key, kind: 'assessment' });
    const winner = difference > 0 ? assessment : project;
    if (!winner) throw new Error('Missing expected original decision');
    const { sourceApplicationId, ...decision } = winner;
    expect(sourceApplicationId).toBe(difference > 0 ? null : example.application.id);
    expect(await read()).toEqual([
      {
        expertId,
        assessmentId,
        kind: difference > 0 ? 'assessment' : 'project_test',
        ...decision,
        savedResultId: difference > 0 ? null : example.resultId,
      },
    ]);
  },
);

it('keeps a newer expired decision over an older valid one, whichever kind it is', async () => {
  for (const [newer, older] of [
    ['assessment', 'project_test'],
    ['project_test', 'assessment'],
  ] as const) {
    const example = await makeAssessmentResultExample(db);
    const other = await makeAssessmentResultExample(db);
    const { expertId } = example.key;
    // An assessment and an expert with no results yet, so only these rows can match.
    const { assessment } = await makeAssessment(db, (await makeUser(db, 'ops')).id);
    const assessmentId = assessment.id;
    const add = (kind: typeof newer, decided: string, expires: string | null, expert = expertId) =>
      db.insert(assessmentResultBaselines).values({
        expertId: expert,
        assessmentId,
        kind,
        status: 'passed',
        score: 90,
        decidedAt: new Date(decided),
        expiresAt: expires === null ? null : new Date(expires),
        updatedAt: new Date(decided),
      });
    await add(older, '2026-01-01T00:00:00Z', null);
    await add(newer, '2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z');
    // Someone else's later decision in the same assessment must stay theirs.
    await add(older, '2026-03-01T00:00:00Z', null, other.key.expertId);
    const expected = await readAssessmentResultCandidate(db, {
      expertId,
      assessmentId,
      kind: newer,
    });
    if (!expected) throw new Error('Missing expected decision');
    expect(
      await readNewestAssessmentDecisions(db, {
        expertIds: [expertId, other.key.expertId],
        assessmentIds: [assessmentId, example.key.assessmentId],
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          expertId,
          assessmentId,
          kind: newer,
          source: expected.source,
          decidedAt: '2026-02-01T00:00:00.000000Z',
          expiresAt: '2026-02-02T00:00:00.000000Z',
          savedResultId: null,
        }),
        expect.objectContaining({ expertId: other.key.expertId, assessmentId, kind: older }),
        expect.objectContaining({ expertId, assessmentId: example.key.assessmentId }),
      ]),
    );
  }
});

it('ignores an undecided attempt, even if it has the highest attempt number', async () => {
  const example = await makeAssessmentResultExample(db);
  await example.addAttempt('graded');
  const [attempt] = await db
    .select()
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, example.attemptId));
  if (!attempt) throw new Error('Missing fixture attempt');
  await db.insert(assessmentAttempts).values({
    ...attempt,
    id: newId(),
    attemptNumber: 2,
    status: 'in_progress',
    passed: null,
    finalScore: null,
    submittedAt: null,
    gradedAt: null,
    endedAt: null,
    endReason: null,
  });
  const { expertId, assessmentId } = example.key;
  const source = { kind: 'attempt', id: example.attemptId };
  expect(await example.candidate()).toMatchObject({ source });
  expect(
    await readNewestAssessmentDecisions(db, {
      expertIds: [expertId],
      assessmentIds: [assessmentId],
    }),
  ).toMatchObject([{ source }]);
});

it('uses an assessment attempt with the exact expiry from its version', async () => {
  const example = await makeAssessmentResultExample(db);
  await example.addAttempt('graded');
  const [attempt] = await db
    .select()
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, example.attemptId));
  if (!attempt) throw new Error('Missing fixture attempt');
  const [version] = await db
    .select()
    .from(assessmentVersions)
    .where(eq(assessmentVersions.id, attempt.assessmentVersionId));
  if (!version) throw new Error('Missing fixture assessment version');
  const versionId = newId();
  await db
    .insert(assessmentVersions)
    .values({ ...version, id: versionId, version: 2, resultValidDays: 1 });
  const jobStep = await makeJobStep(
    db,
    example.application.jobId,
    2,
    'assessment',
    example.key.assessmentId,
  );
  const step = await makeApplicationStep(db, example.application, jobStep.id);
  const id = newId();
  const later = sql`${decidedAt.toISOString()}::timestamptz + interval '1 microsecond'`;
  await db.insert(assessmentAttempts).values({
    ...attempt,
    id,
    assessmentVersionId: versionId,
    applicationStepId: step.id,
    attemptNumber: 2,
    gradedAt: later,
    startedAt: later,
    submittedAt: later,
    endedAt: later,
  });
  const { expertId, assessmentId } = example.key;
  const assessment = await readAssessmentResultCandidate(db, {
    expertId,
    assessmentId,
    kind: 'assessment',
  });
  if (!assessment) throw new Error('Missing expected assessment decision');
  const { sourceApplicationId, ...decision } = assessment;
  expect(sourceApplicationId).toBe(example.application.id);
  expect(decision).toMatchObject({
    source: { id },
    decidedAt: '2026-12-02T10:00:00.100001Z',
    expiresAt: '2026-12-03T10:00:00.100001Z',
  });
  expect(
    await readNewestAssessmentDecisions(db, {
      expertIds: [expertId.toUpperCase()],
      assessmentIds: [assessmentId.toUpperCase()],
    }),
  ).toEqual([{ expertId, assessmentId, kind: 'assessment', ...decision, savedResultId: null }]);
});

it('keeps original decisions independently of the clock, filters scopes and excludes erased experts', async () => {
  const expired = await makeAssessmentResultExample(db);
  const future = await makeAssessmentResultExample(db);
  await expired.addAttempt('expired');
  await future.addAttempt('in_progress');
  await db.insert(assessmentResultBaselines).values({
    ...future.key,
    kind: 'assessment',
    status: 'failed',
    decidedAt: new Date('2099-01-01T00:00:00Z'),
    updatedAt: new Date('2099-01-01T00:00:00Z'),
  });
  const read = (expertIds: string[], assessmentIds: string[]) =>
    readNewestAssessmentDecisions(db, { expertIds, assessmentIds });
  expect(
    await read(
      [expired.key.expertId, future.key.expertId],
      [expired.key.assessmentId, future.key.assessmentId],
    ),
  ).toEqual(
    expect.arrayContaining(
      [
        { ...expired.key, source: { kind: 'baseline', id: expired.baselineId } },
        { ...future.key, kind: 'assessment', decidedAt: '2099-01-01T00:00:00.000000Z' },
      ].map((row) => expect.objectContaining(row)),
    ),
  );
  expect(await read([future.key.expertId], [expired.key.assessmentId])).toEqual([]);
  await db.transaction((tx) =>
    eraseExpertPersonalData(tx, expired.key.expertId, { actorUserId: null }),
  );
  expect(await read([expired.key.expertId], [expired.key.assessmentId])).toEqual([]);
  expect(await read([], [future.key.assessmentId])).toEqual([]);
  expect(await read([future.key.expertId], [])).toEqual([]);
  const ids = Array.from({ length: 500 }, () => newId());
  expect(await read(ids, [future.key.assessmentId])).toEqual([]);
  await expect(read([...ids, newId()], [future.key.assessmentId])).rejects.toThrow(
    'At most 500 experts',
  );
  await expect(read(['bad'], [future.key.assessmentId])).rejects.toThrow('Invalid result scope ID');
  await expect(read(ids, ['bad'])).rejects.toThrow('Invalid result scope ID');
});
