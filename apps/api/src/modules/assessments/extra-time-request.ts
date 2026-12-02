import {
  applications,
  applicationSteps,
  assessmentAdjustments,
  assessments,
  jobSteps,
  newId,
  users,
  type Db,
} from '@aptura/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { lockAttemptExpert } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { readExtraTime } from './extra-time-view.js';

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This assessment is not available to you.',
  });

/**
 * An expert asks for extra time on a timed assessment (compliance C8). It saves a `requested`
 * adjustment and an event, and the ops notifications slot lists it. No reason is asked for or
 * kept. It never grants time: a person decides. Asking again while a request is open, or once
 * time is approved, changes nothing and returns what is saved. The same request ID twice saves
 * one row.
 */
export function requestExtraTime(
  deps: { db: Db },
  expertId: string,
  input: { assessmentId: string; requestId: string },
) {
  return retryableTransaction(deps.db, async (tx) => {
    const owner = await lockAttemptExpert(tx, expertId);
    if (owner === null || owner.status !== 'active' || owner.anonymizedAt !== null) {
      throw notFound();
    }
    // Only an assessment the expert has been asked to take, in one of their applications.
    const [step] = await tx
      .select({ id: applicationSteps.id })
      .from(applicationSteps)
      .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
      .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
      .where(
        and(eq(applications.expertId, expertId), eq(jobSteps.assessmentId, input.assessmentId)),
      )
      .limit(1);
    if (step === undefined) throw notFound();

    const [replay] = await tx
      .select({ assessmentId: assessmentAdjustments.assessmentId })
      .from(assessmentAdjustments)
      .where(
        and(
          eq(assessmentAdjustments.expertId, expertId),
          eq(assessmentAdjustments.requestId, input.requestId),
        ),
      );
    if (replay !== undefined && replay.assessmentId !== input.assessmentId) throw notFound();
    const current = await readExtraTime(tx, expertId, input.assessmentId);
    if (replay !== undefined || current.status === 'requested' || current.status === 'approved') {
      return current;
    }

    const id = newId();
    await tx.insert(assessmentAdjustments).values({
      id,
      expertId,
      assessmentId: input.assessmentId,
      status: 'requested',
      requestId: input.requestId,
    });
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'assessment_adjustment.requested',
      subjectType: 'assessment_adjustment',
      subjectId: id,
      payload: { assessmentId: input.assessmentId },
    });
    return readExtraTime(tx, expertId, input.assessmentId);
  });
}

/** Ops: open extra-time requests, oldest first. The alert in the ops header reads this. */
export async function listExtraTimeRequests(db: Db) {
  const rows = await db
    .select({
      adjustmentId: assessmentAdjustments.id,
      expertId: assessmentAdjustments.expertId,
      expertName: users.fullName,
      assessmentTitle: assessments.title,
      requestedAt: assessmentAdjustments.createdAt,
    })
    .from(assessmentAdjustments)
    .innerJoin(users, eq(users.id, assessmentAdjustments.expertId))
    .innerJoin(assessments, eq(assessments.id, assessmentAdjustments.assessmentId))
    .where(and(eq(assessmentAdjustments.status, 'requested'), isNull(users.anonymizedAt)))
    .orderBy(asc(assessmentAdjustments.createdAt), asc(assessmentAdjustments.id))
    .limit(50);
  return rows.map((row) => ({ ...row, requestedAt: row.requestedAt.toISOString() }));
}
