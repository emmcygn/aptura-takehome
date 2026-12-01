import type { StepKind, Tx } from '@aptura/db';
import { recordEvent } from './events/record-event.js';
import { enqueueInTx } from './jobs/outbox.js';

/**
 * How every step runner reports its result. Records `step.completed` and, in
 * the same transaction, queues the job that tells the step engine (strand 1,
 * `modules/applications/handlers.ts`). The engine updates the application
 * step; runners never do. Returns the event id.
 */
export async function reportStepCompleted(
  tx: Tx,
  result: {
    /** Who finished the step; null for automatic grading. */
    actor: Parameters<typeof recordEvent>[1]['actor'];
    applicationStepId: string;
    applicationId: string;
    expertId: string;
    kind: StepKind;
    passed: boolean;
    /** 0 to 100, or null when the step has no score. */
    score: number | null;
  },
): Promise<string> {
  const eventId = await recordEvent(tx, {
    actor: result.actor,
    type: 'step.completed',
    subjectType: 'application_step',
    subjectId: result.applicationStepId,
    expertId: result.expertId,
    payload: {
      applicationId: result.applicationId,
      kind: result.kind,
      passed: result.passed,
      score: result.score,
    },
  });
  await enqueueInTx(tx, 'step.completed', { eventId });
  return eventId;
}
