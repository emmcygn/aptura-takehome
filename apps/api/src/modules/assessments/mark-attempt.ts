import type { JobContext } from '../../core/jobs/handler.js';
import { retryableTransaction } from '../../core/transaction.js';
import { lockAttempt, tryMarking } from './lifecycle.js';

/** Safe to repeat: the saved generation and try decide whether this job still counts. */
export function handleMarkAttempt(
  job: { attemptId: string; generation: number; tryNumber: number },
  ctx: Pick<JobContext, 'db'>,
): Promise<void> {
  return retryableTransaction(ctx.db, async (tx) => {
    const row = await lockAttempt(tx, { attemptId: job.attemptId });
    if (row !== null) await tryMarking(tx, row, job);
  });
}
