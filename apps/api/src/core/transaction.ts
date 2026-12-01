import type { Db, Tx } from '@aptura/db';
import { findDatabaseError } from './errors/describe-error.js';

const MAX_ATTEMPTS = 3;

/** Deadlock and serialization failure: Postgres undid the transaction; trying again may work. */
export function isTemporaryConflict(error: unknown): boolean {
  const sqlState = findDatabaseError(error)?.sqlState;
  return sqlState === '40P01' || sqlState === '40001';
}

/**
 * Runs a transaction, and runs all of it again (3 tries in total) after a
 * deadlock or a serialization failure.
 *
 * `work` may run more than once, so it must only touch the database through
 * `tx`: no network calls, no queue sends (use `enqueueInTx`), no changes to
 * variables outside it. If that does not fit, use `db.transaction`, which never
 * retries. Both use READ COMMITTED, which the attempt limit relies on.
 */
export async function retryableTransaction<T>(db: Db, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(work, { isolationLevel: 'read committed' });
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isTemporaryConflict(error)) throw error;
      // Wait a random time, so two transactions do not collide again in step.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50 * attempt));
    }
  }
}
