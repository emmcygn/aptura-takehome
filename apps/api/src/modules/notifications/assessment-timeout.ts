import { assessmentAttempts, events, users } from '@aptura/db';
import { and, eq, isNull } from 'drizzle-orm';
import { readEvent } from '../../core/events/read-event.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { retryableTransaction } from '../../core/transaction.js';
import { writeNotifications } from './write-notifications.js';

/** The submission event is canonical even when the grade commits with it. */
export function dispatchAssessmentTimeout({ eventId }: { eventId: string }, { db }: JobContext) {
  return retryableTransaction(db, async (tx) => {
    const [header] = await tx
      .select({ type: events.type })
      .from(events)
      .where(eq(events.id, eventId));
    if (header?.type !== 'assessment_attempt.submitted') return;
    const submission = await readEvent(tx, eventId, 'assessment_attempt.submitted');
    if (submission.payload.endReason !== 'time_limit' || submission.expertId === null) return;
    const expertId = submission.expertId;
    const [expert] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, expertId),
          eq(users.role, 'expert'),
          eq(users.status, 'active'),
          isNull(users.anonymizedAt),
        ),
      )
      .for('update');
    if (expert === undefined) return;
    const [attempt] = await tx
      .select({ stepId: assessmentAttempts.applicationStepId })
      .from(assessmentAttempts)
      .where(
        and(
          eq(assessmentAttempts.id, submission.subjectId),
          eq(assessmentAttempts.expertId, expertId),
          eq(assessmentAttempts.assessmentId, submission.payload.assessmentId),
        ),
      );
    if (attempt?.stepId == null) return;
    await writeNotifications(tx, eventId, [expertId], {
      channel: 'in_app',
      type: 'assessment_attempt.submitted',
      title: 'Practice quiz time limit reached',
      body: 'Your saved answers were handed in when time ran out.',
      data: { href: `/assessments/start/step/${attempt.stepId}` },
    });
  });
}
