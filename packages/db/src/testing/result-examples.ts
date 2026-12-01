import { eq } from 'drizzle-orm';
import { assessmentResults, readAssessmentResultCandidate } from '../assessment-results.js';
import type { Db } from '../client.js';
import { newId } from '../ids.js';
import {
  assessmentAttempts,
  assessmentResultBaselines,
  expertStepResults,
} from '../schema/index.js';
import {
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
} from './fixtures.js';

export const decidedAt = new Date('2026-12-02T10:00:00.100Z');
export const expiresAt = new Date('2026-12-03T10:00:00.100Z');

export async function makeAssessmentResultExample(db: Db) {
  const expert = await makeUser(db, 'expert');
  const ops = await makeUser(db, 'ops');
  const project = await makeProject(db, ops.id);
  const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: null });
  const key = { expertId: expert.id, assessmentId: assessment.id, kind: 'project_test' as const };
  const baselineId = newId();
  const resultId = newId();
  const attemptId = newId();
  const job = await makeJob(db, ops.id, project.id);
  const jobStep = await makeJobStep(db, job.id, 1, key.kind, key.assessmentId);
  const application = await makeApplication(db, expert.id, job.id);
  const step = await makeApplicationStep(db, application, jobStep.id);
  await db.insert(assessmentResultBaselines).values({
    ...key,
    id: baselineId,
    status: 'passed',
    score: null,
    decidedAt,
    expiresAt,
    sourceApplicationId: application.id,
    updatedAt: decidedAt,
  });
  const projectBaseline = () =>
    db
      .update(expertStepResults)
      .set({
        sourceAttemptId: null,
        sourceBaselineId: baselineId,
        score: null,
      })
      .where(eq(expertStepResults.id, resultId));
  const projectAttempt = () =>
    db
      .update(expertStepResults)
      .set({
        sourceAttemptId: attemptId,
        sourceBaselineId: null,
        score: 99,
      })
      .where(eq(expertStepResults.id, resultId));
  await db.insert(expertStepResults).values({
    ...key,
    id: resultId,
    sourceBaselineId: baselineId,
    status: 'passed',
    decidedAt,
    expiresAt,
  });
  const addAttempt = (status: 'graded' | 'expired' | 'in_progress') =>
    db.insert(assessmentAttempts).values({
      id: attemptId,
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      projectId: project.id,
      applicationId: application.id,
      applicationStepId: step.id,
      attemptNumber: 1,
      status,
      startedAt: decidedAt,
      ...(status === 'graded'
        ? { passed: true, finalScore: 99, submittedAt: decidedAt, gradedAt: decidedAt }
        : {}),
    });
  const current = (asOf = decidedAt) =>
    assessmentResults.getCurrent(db, { asOf, expertIds: [expert.id] });
  const pass = (source: { kind: 'attempt' | 'baseline'; id: string }, asOf = decidedAt) =>
    assessmentResults.getPassState(db, { ...key, stepKind: key.kind, source, asOf });
  const candidate = () => readAssessmentResultCandidate(db, key);
  return {
    key,
    baselineId,
    attemptId,
    resultId,
    application,
    step,
    projectBaseline,
    projectAttempt,
    addAttempt,
    current,
    pass,
    candidate,
  };
}
