import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import {
  aiAssessments,
  assignmentQualityReviews,
  assignmentWorkSamples,
  projectAssignments,
} from './schema/index.js';
import { makeProject, makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;
let opsId: string;
let assignmentId: string;

const at = new Date('2026-11-01T09:00:00Z');
const hours = (n: number) => new Date(at.getTime() + n * 3_600_000);

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
  opsId = (await makeUser(db, 'ops')).id;
  const expertId = (await makeUser(db, 'expert')).id;
  const project = await makeProject(db, opsId);
  const [assignment] = await db
    .insert(projectAssignments)
    .values({ projectId: project.id, expertId, assignedBy: opsId })
    .returning();
  if (!assignment) throw new Error('no assignment');
  assignmentId = assignment.id;
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

const review = (fields: Partial<typeof assignmentQualityReviews.$inferInsert> = {}) => ({
  assignmentId,
  metrics: { n: 6 },
  dimensionScores: {},
  composite: 80,
  bandLow: 74,
  bandHigh: 86,
  tier: 'eligible' as const,
  rubricVersion: 'quality-v1',
  ...fields,
});

describe('assignment_work_samples', () => {
  it('keeps one row per task, and scores between 1 and 5', async () => {
    await db.insert(assignmentWorkSamples).values({
      assignmentId,
      taskRef: 'task_001',
      assignedAt: at,
      dueAt: hours(48),
      submittedAt: hours(20),
      outputText: 'A made-up answer.',
      goldCorrect: true,
    });
    const duplicate = await rejectionOf(
      db
        .insert(assignmentWorkSamples)
        .values({ assignmentId, taskRef: 'task_001', assignedAt: at }),
    );
    expect(duplicate).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'assignment_work_samples_task_unique',
    });
    const score = await rejectionOf(
      db.insert(assignmentWorkSamples).values({
        assignmentId,
        taskRef: 'task_002',
        assignedAt: at,
        reviewerScore: 6,
        reviewedAt: at,
      }),
    );
    expect(score.constraint).toBe('assignment_work_samples_reviewer_score_check');
  });

  it('needs a review time with a score, and no submission for abandoned work', async () => {
    const noTime = await rejectionOf(
      db
        .insert(assignmentWorkSamples)
        .values({ assignmentId, taskRef: 'task_003', assignedAt: at, reviewerScore: 4 }),
    );
    expect(noTime.constraint).toBe('assignment_work_samples_reviewed_check');
    const abandoned = await rejectionOf(
      db.insert(assignmentWorkSamples).values({
        assignmentId,
        taskRef: 'task_004',
        assignedAt: at,
        abandoned: true,
        submittedAt: hours(1),
      }),
    );
    expect(abandoned.constraint).toBe('assignment_work_samples_submitted_check');
  });
});

describe('ai_assessments', () => {
  it('accepts known flags and a confidence between 0 and 1', async () => {
    const [sample] = await db
      .select({ id: assignmentWorkSamples.id })
      .from(assignmentWorkSamples)
      .where(eq(assignmentWorkSamples.taskRef, 'task_001'));
    if (!sample) throw new Error('no sample');
    const row = {
      workSampleId: sample.id,
      assessor: 'fake-v1' as const,
      rubricVersion: 'rubric-v1',
      criterionScores: { accuracy: 4, depth: 4, clarity: 5, instruction_following: 4 },
      pass: true,
      rationale: 'Made-up rationale.',
      confidence: 0.8,
    };
    await db.insert(aiAssessments).values(row);
    const flag = await rejectionOf(db.insert(aiAssessments).values({ ...row, flags: ['rude'] }));
    expect(flag.constraint).toBe('ai_assessments_flags_check');
    const confidence = await rejectionOf(
      db.insert(aiAssessments).values({ ...row, confidence: 1.5 }),
    );
    expect(confidence.code).toBe(SQLSTATE.checkViolation);
  });
});

describe('assignment_quality_reviews', () => {
  it('refuses unknown reason codes and a band that does not hold the composite', async () => {
    const reason = await rejectionOf(
      db.insert(assignmentQualityReviews).values(review({ reasonCodes: ['VIBES'] })),
    );
    expect(reason.constraint).toBe('assignment_quality_reviews_reasons_check');
    const band = await rejectionOf(
      db.insert(assignmentQualityReviews).values(review({ bandLow: 81 })),
    );
    expect(band.constraint).toBe('assignment_quality_reviews_scores_check');
  });

  it('makes a compliance breach mean do not re-staff, even with an override', async () => {
    const breach = await rejectionOf(
      db.insert(assignmentQualityReviews).values(review({ complianceBreach: true })),
    );
    expect(breach.constraint).toBe('assignment_quality_reviews_compliance_check');
    await db
      .insert(assignmentQualityReviews)
      .values(
        review({ complianceBreach: true, tier: 'do_not_restaff', reasonCodes: ['COMPLIANCE'] }),
      );
    const lifted = await rejectionOf(
      db
        .update(assignmentQualityReviews)
        .set({
          humanOverrideTier: 'eligible',
          overrideReason: 'Made-up reason that is long enough.',
          overrideBy: opsId,
          overrideAt: new Date(),
        })
        .where(eq(assignmentQualityReviews.assignmentId, assignmentId)),
    );
    expect(lifted.constraint).toBe('assignment_quality_reviews_compliance_check');
  });

  it('needs who, when and why for an override', async () => {
    await db
      .update(assignmentQualityReviews)
      .set({ complianceBreach: false, tier: 'eligible', reasonCodes: [] })
      .where(eq(assignmentQualityReviews.assignmentId, assignmentId));
    const noReason = await rejectionOf(
      db
        .update(assignmentQualityReviews)
        .set({ humanOverrideTier: 'needs_review', overrideBy: opsId, overrideAt: new Date() })
        .where(eq(assignmentQualityReviews.assignmentId, assignmentId)),
    );
    expect(noReason.constraint).toBe('assignment_quality_reviews_override_check');
    const short = await rejectionOf(
      db
        .update(assignmentQualityReviews)
        .set({
          humanOverrideTier: 'needs_review',
          overrideReason: 'short',
          overrideBy: opsId,
          overrideAt: new Date(),
        })
        .where(eq(assignmentQualityReviews.assignmentId, assignmentId)),
    );
    expect(short.constraint).toBe('assignment_quality_reviews_override_reason_check');
    await db
      .update(assignmentQualityReviews)
      .set({
        humanOverrideTier: 'needs_review',
        overrideReason: 'Client flagged two late hand-ins.',
        overrideBy: opsId,
        overrideAt: new Date(),
      })
      .where(eq(assignmentQualityReviews.assignmentId, assignmentId));
    const [saved] = await db
      .select({ tier: assignmentQualityReviews.humanOverrideTier })
      .from(assignmentQualityReviews)
      .where(eq(assignmentQualityReviews.assignmentId, assignmentId));
    expect(saved?.tier).toBe('needs_review');
  });
});
