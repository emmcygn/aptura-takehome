import { processedJobs, type Db, type Tx } from '@aptura/db';
import { retryableTransaction } from '../transaction.js';

/**
 * Applies a job's database changes exactly once, however often the job is
 * delivered. "Already applied" is saved in the same transaction as `change`:
 * if `change` fails neither is saved and the next delivery tries again, and a
 * duplicate running at the same time waits for the first one to finish.
 *
 * `change` can run more than once (see `retryableTransaction`), so it must
 * only use `tx`. Do slow or outside work before calling this, and make that
 * part safe to repeat. Queue follow-up jobs with `enqueueInTx(tx, ...)`.
 *
 * Returns whether this call applied the change.
 */
export function applyOnce(
  db: Db,
  job: { jobId: string; effect: string },
  change: (tx: Tx) => Promise<void>,
  prepare?: (tx: Tx) => Promise<boolean>,
): Promise<boolean> {
  return retryableTransaction(db, async (tx) => {
    if (prepare !== undefined && !(await prepare(tx))) return false;
    const recorded = await tx
      .insert(processedJobs)
      .values(job)
      .onConflictDoNothing()
      .returning({ jobId: processedJobs.jobId });
    if (recorded.length === 0) return false;
    await change(tx);
    return true;
  });
}
