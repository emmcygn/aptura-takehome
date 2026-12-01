import {
  applicationSteps,
  applications,
  expertProfiles,
  jobSteps,
  lockExpertForPersonalData,
  users,
} from '@aptura/db';
import type { StepKind, Tx } from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AppError } from './errors/app-error.js';
import { recordEvent } from './events/record-event.js';

/** Temporary assessment writer. T5b replaces it with saved-attempt reconciliation. */
export async function completeStubStep(
  tx: Tx,
  step: { applicationStepId: string; expertId: string; kind: StepKind },
): Promise<void> {
  await lockExpertForPersonalData(tx, step.expertId);
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, step.expertId), eq(users.status, 'active')));
  if (owner !== undefined) {
    await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, owner.id))
      .for('key share');
  }
  const [application] =
    owner === undefined
      ? []
      : await tx
          .select({ id: applications.id, status: applications.status })
          .from(applications)
          .innerJoin(applicationSteps, eq(applicationSteps.applicationId, applications.id))
          .where(
            and(
              eq(applicationSteps.id, step.applicationStepId),
              eq(applications.expertId, owner.id),
            ),
          )
          .for('update', { of: applications });
  const [found] =
    application === undefined
      ? []
      : await tx
          .select({ id: applicationSteps.id, status: applicationSteps.status })
          .from(applicationSteps)
          .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
          .where(
            and(
              eq(applicationSteps.id, step.applicationStepId),
              eq(applicationSteps.applicationId, application.id),
              eq(jobSteps.kind, step.kind),
            ),
          )
          .for('update', { of: applicationSteps });
  if (application === undefined || found === undefined) {
    throw new AppError({
      code: 'NOT_FOUND',
      reason: 'step_not_found',
      message: 'This step does not exist.',
    });
  }
  if (
    application.status === 'withdrawn' ||
    application.status === 'declined' ||
    application.status === 'staffed'
  )
    return;
  if (found.status === 'locked') {
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'step_locked',
      message: 'Finish the steps before this one first.',
    });
  }
  const [updated] = await tx
    .update(applicationSteps)
    .set({ status: 'passed', score: 100, completedAt: sql`now()` })
    .where(
      and(
        eq(applicationSteps.id, found.id),
        inArray(applicationSteps.status, ['available', 'in_progress']),
      ),
    )
    .returning({ id: applicationSteps.id });
  if (updated === undefined) return;
  await recordEvent(tx, {
    actor: null,
    type: 'step.completed',
    subjectType: 'application_step',
    subjectId: updated.id,
    expertId: step.expertId,
    payload: { applicationId: application.id, kind: step.kind, passed: true, score: 100 },
  });
}
