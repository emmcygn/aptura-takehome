import {
  applicationSteps,
  assessmentAttempts,
  assessmentResults,
  getAttemptCutoff,
  readAssessmentResultCandidate,
  readAssessmentRetryAt,
  readLatestAssessmentVersionQuota,
  readSavedAssessmentAttempts,
  assessmentTimestampText,
  type Tx,
} from '@aptura/db';
import { and, asc, eq } from 'drizzle-orm';
import type {
  AssessmentAccess,
  AssessmentBinding,
  AssessmentTarget,
  AttemptProgressReader,
  StartStatus,
} from '../../contracts/attempts.js';
import { toAttemptProgress } from '../../contracts/attempts.js';
import { chooseTestStepState, readNewestStepAttempt } from '../../core/steps.js';

export function readOpenAttempts(tx: Tx, expertId: string) {
  return tx
    .select({
      id: assessmentAttempts.id,
      stepId: assessmentAttempts.applicationStepId,
      applicationId: assessmentAttempts.applicationId,
      projectId: assessmentAttempts.projectId,
      versionId: assessmentAttempts.assessmentVersionId,
      assessmentId: assessmentAttempts.assessmentId,
      dueAt: assessmentTimestampText<string | null>(assessmentAttempts.dueAt),
    })
    .from(assessmentAttempts)
    .where(
      and(eq(assessmentAttempts.expertId, expertId), eq(assessmentAttempts.status, 'in_progress')),
    )
    .orderBy(asc(assessmentAttempts.id));
}

export function matchesTarget(
  attempt: Awaited<ReturnType<typeof readOpenAttempts>>[number],
  target: AssessmentTarget,
) {
  return target.kind === 'application_step' && attempt.stepId === target.applicationStepId;
}

export async function currentPassBlock(
  tx: Tx,
  expertId: string,
  binding: AssessmentBinding,
  asOf: Date,
) {
  const key = { expertId, kind: binding.stepKind, assessmentId: binding.assessmentId };
  const candidate = await readAssessmentResultCandidate(tx, key);
  if (binding.applicationStepId === null) return null;
  const sitting = await readNewestStepAttempt(tx, binding.applicationStepId, key.assessmentId);
  const step = chooseTestStepState(
    sitting,
    candidate,
    asOf.toISOString().replace('Z', '000Z'),
    true,
  );
  if (step.status !== 'passed') return null;

  const sourceId = step.resultAttemptId ?? step.resultBaselineId;
  if (candidate?.source.id !== sourceId) {
    const [saved] = await tx
      .select({ source: applicationSteps.resultAttemptId, status: applicationSteps.status })
      .from(applicationSteps)
      .where(eq(applicationSteps.id, binding.applicationStepId));
    return saved?.source === sourceId && saved.status === 'passed'
      ? 'already_passed'
      : 'result_updating';
  }
  const current = await assessmentResults.getCurrent(tx, {
    expertIds: [expertId],
    assessmentIds: [key.assessmentId],
    asOf,
  });
  return current.some(
    (result) =>
      result.kind === key.kind &&
      result.source.kind === candidate.source.kind &&
      result.source.id === candidate.source.id,
  )
    ? 'already_passed'
    : 'result_updating';
}

export function createAttemptProgressReader(access: AssessmentAccess): AttemptProgressReader {
  return {
    async read(tx, { expertId, attemptIds }) {
      return (await readSavedAssessmentAttempts(tx, expertId, attemptIds)).map(toAttemptProgress);
    },
    async getStartStatus(tx, { expertId, target, asOf }): Promise<StartStatus> {
      const open = await readOpenAttempts(tx, expertId);
      const same = open.find((attempt) => matchesTarget(attempt, target));
      if (same !== undefined) {
        const continuing = await access.assertCanContinue(tx, {
          expertId,
          attemptId: same.id,
          asOf,
        });
        return continuing.ok
          ? { status: 'resume', attemptId: same.id, cutoffAt: getAttemptCutoff(same.dueAt) }
          : { status: 'ops_required', reason: 'access_ended' };
      }
      const check = await access.assertCanStart(tx, { expertId, target, asOf });
      if (!check.ok) return { status: 'blocked', reason: check.reason };
      const pass = await currentPassBlock(tx, expertId, check.binding, asOf);
      if (pass !== null) return { status: 'blocked', reason: pass };

      for (const attempt of open) {
        if ((await access.assertCanContinue(tx, { expertId, attemptId: attempt.id, asOf })).ok) {
          return { status: 'other_attempt_open', attemptId: attempt.id };
        }
      }
      const [waiting] = await tx
        .select({ id: assessmentAttempts.id })
        .from(assessmentAttempts)
        .where(
          and(
            eq(assessmentAttempts.expertId, expertId),
            eq(assessmentAttempts.assessmentId, check.binding.assessmentId),
            eq(assessmentAttempts.status, 'submitted'),
          ),
        )
        .limit(1);
      if (waiting !== undefined) return { status: 'blocked', reason: 'result_pending' };
      const version = await readLatestAssessmentVersionQuota(
        tx,
        expertId,
        check.binding.assessmentId,
      );
      if (version === null) return { status: 'blocked', reason: 'assessment_not_published' };
      if (version.remaining === 0) return { status: 'ops_required', reason: 'no_attempts_left' };

      const retryAt = await readAssessmentRetryAt(tx, expertId, check.binding.assessmentId);
      if (retryAt !== null && retryAt > asOf.toISOString().replace('Z', '000Z')) {
        return { status: 'cooldown', retryAt: new Date(retryAt) };
      }
      return { status: 'ready', versionId: version.versionId, remaining: version.remaining };
    },
  };
}
