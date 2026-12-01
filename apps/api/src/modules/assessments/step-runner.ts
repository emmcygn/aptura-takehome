import { applications, applicationSteps, jobSteps } from '@aptura/db';
import type { StepRunner } from '@aptura/ports';
import { and, eq } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import { reportStepCompleted } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { SeamDeps } from '../../seams.js';

const KINDS = ['assessment', 'project_test'] as const;

/** The runners for `assessment` and `project_test` steps. */
export function createAssessmentRunners(deps: SeamDeps): StepRunner[] {
  return KINDS.map((kind) => ({ kind, start: (step) => passInstantly(deps, kind, step) }));
}

/**
 * STUB(strand-3): reports a pass with a score of 100 as soon as the step is
 * started. Starting a step that is already done reports nothing.
 */
async function passInstantly(
  { db, env }: SeamDeps,
  kind: (typeof KINDS)[number],
  step: { applicationStepId: string; expertId: string },
): Promise<{ url: string }> {
  await retryableTransaction(db, async (tx) => {
    const [found] = await tx
      .select({ applicationId: applicationSteps.applicationId, status: applicationSteps.status })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(
        and(
          eq(applicationSteps.id, step.applicationStepId),
          eq(applications.expertId, step.expertId),
          eq(jobSteps.kind, kind),
        ),
      );
    if (found === undefined) {
      throw new AppError({
        code: 'NOT_FOUND',
        reason: 'step_not_found',
        message: 'This step does not exist.',
      });
    }
    if (found.status === 'locked') {
      throw new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'step_locked',
        message: 'Finish the steps before this one first.',
      });
    }
    if (found.status !== 'available' && found.status !== 'in_progress') return;
    await reportStepCompleted(tx, {
      actor: null,
      applicationStepId: step.applicationStepId,
      applicationId: found.applicationId,
      expertId: step.expertId,
      kind,
      passed: true,
      score: 100,
    });
  });
  return { url: `${env.EXPERT_APP_URL.replace(/\/+$/, '')}/applications` };
}
