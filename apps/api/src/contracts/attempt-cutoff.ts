import type { Tx } from '@aptura/db';

/** Optional timed-attempt recovery inside the already locked reconciliation transaction. */
export interface AttemptCutoff {
  closeIfDue(tx: Tx, input: { attemptId: string; expertId: string; asOf: Date }): Promise<void>;
}
