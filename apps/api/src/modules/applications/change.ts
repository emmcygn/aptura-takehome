import { voidAssessmentAttempt, type Tx } from '@aptura/db';
import { queueAttemptChange } from '../../core/steps.js';

/** The caller authorizes and audits the correction in the same transaction. */
export async function voidAndQueueAttempt(
  tx: Tx,
  attemptId: string,
  referenceOnlyUserIds: readonly string[] = [],
) {
  const outcome = await voidAssessmentAttempt(tx, attemptId, referenceOnlyUserIds);
  if (outcome === 'voided') await queueAttemptChange(tx, attemptId);
  return outcome;
}
