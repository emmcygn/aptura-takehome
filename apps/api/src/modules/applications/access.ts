import { assessmentAttempts, assessments, expertProfiles, users, type Tx } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import type { AccessCheck, AssessmentAccess } from '../../contracts/attempts.js';
import {
  isOpenTestPhase,
  isTestStep,
  hasCurrentTestPrerequisites,
  readTestSteps,
} from '../../core/steps.js';

async function account(tx: Tx, expertId: string, continuing: boolean) {
  const [person] = await tx
    .select({
      status: users.status,
      pool: expertProfiles.poolStatus,
      anonymizedAt: users.anonymizedAt,
    })
    .from(users)
    .innerJoin(expertProfiles, eq(users.id, expertProfiles.userId))
    .where(eq(users.id, expertId));
  return (
    person?.status === 'active' &&
    person.anonymizedAt === null &&
    (person.pool === 'active' || (continuing && person.pool === 'paused'))
  );
}

async function stepAccess(
  tx: Tx,
  expertId: string,
  stepId: string,
  asOf: Date,
  attemptAssessmentId?: string,
): Promise<AccessCheck> {
  const [target] = await readTestSteps(tx, expertId, { stepId });
  if (target === undefined || !isTestStep(target.kind) || target.assessmentId === null) {
    return { ok: false, reason: 'not_found' };
  }
  const continuing = attemptAssessmentId !== undefined;
  if (!(await account(tx, expertId, continuing))) return { ok: false, reason: 'account_blocked' };
  if (!isOpenTestPhase(target.applicationStatus, target.kind)) {
    return { ok: false, reason: 'application_closed' };
  }
  if (target.kind === 'project_test') return { ok: false, reason: 'consent_required' };
  if (continuing && attemptAssessmentId !== target.assessmentId) {
    return { ok: false, reason: 'requirement_changed' };
  }
  const { step } = target;
  if (!continuing) {
    if (step.status === 'waived') return { ok: false, reason: 'step_done' };
    if (
      step.status === 'passed' &&
      step.resultAttemptId === null &&
      step.resultBaselineId === null
    ) {
      return { ok: false, reason: 'result_pending' };
    }
    if (step.status === 'locked') return { ok: false, reason: 'step_locked' };
    if (
      !(await hasCurrentTestPrerequisites(
        tx,
        target,
        expertId,
        asOf.toISOString().replace('Z', '000Z'),
      ))
    ) {
      return { ok: false, reason: 'step_locked' };
    }
    const [assessment] = await tx
      .select({ status: assessments.status })
      .from(assessments)
      .where(eq(assessments.id, target.assessmentId));
    if (assessment?.status !== 'active') return { ok: false, reason: 'assessment_not_published' };
  }
  return {
    ok: true,
    binding: {
      assessmentId: target.assessmentId,
      stepKind: target.kind,
      applicationStepId: step.id,
      applicationId: step.applicationId,
      project: null,
      consent: null,
    },
  };
}

export const assessmentAccess: AssessmentAccess = {
  assertCanStart(tx, { expertId, target, asOf }) {
    return target.kind === 'project_requirement'
      ? Promise.resolve({ ok: false, reason: 'consent_required' })
      : stepAccess(tx, expertId, target.applicationStepId, asOf);
  },
  async assertCanContinue(tx, { expertId, attemptId, asOf }) {
    const [attempt] = await tx
      .select({
        stepId: assessmentAttempts.applicationStepId,
        assessmentId: assessmentAttempts.assessmentId,
        projectId: assessmentAttempts.projectId,
      })
      .from(assessmentAttempts)
      .where(and(eq(assessmentAttempts.id, attemptId), eq(assessmentAttempts.expertId, expertId)));
    if (attempt === undefined) return { ok: false, reason: 'not_found' };
    if (attempt.stepId === null || attempt.projectId !== null) {
      return { ok: false, reason: 'consent_required' };
    }
    return stepAccess(tx, expertId, attempt.stepId, asOf, attempt.assessmentId);
  },
};
