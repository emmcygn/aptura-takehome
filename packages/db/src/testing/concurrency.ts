import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import type { Db, Tx } from '../client.js';

/** A transaction a test holds open, so it decides the order things happen in. */
export interface OpenTransaction {
  tx: Tx;
  /** Backend process id, for {@link untilBlocked}. */
  pid: number;
  /** Rejects if a statement in the transaction failed. */
  commit(): Promise<void>;
  /** Never rejects. Safe after commit(), so it can go in a `finally`. */
  rollback(): Promise<void>;
}

/**
 * Open a transaction on its own connection. At REPEATABLE READ and above its
 * snapshot is already taken when this returns. `db` needs a free connection
 * for each open transaction.
 */
export async function openTransaction(
  db: Db,
  config?: PgTransactionConfig,
): Promise<OpenTransaction> {
  let decide: (outcome: 'commit' | 'rollback') => void = () => {};
  const decision = new Promise<'commit' | 'rollback'>((resolve) => {
    decide = resolve;
  });
  let finished: Promise<void> = Promise.resolve();
  const opened = await new Promise<{ tx: Tx; pid: number }>((resolve, reject) => {
    finished = db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '12s'`);
      const [row] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      if (!row) throw new Error('no backend pid');
      resolve({ tx, pid: row.pid });
      if ((await decision) === 'rollback') tx.rollback();
    }, config);
    finished.catch(reject);
  });
  return {
    ...opened,
    commit: () => {
      decide('commit');
      return finished;
    },
    rollback: async () => {
      decide('rollback');
      await finished.catch(() => {});
    },
  };
}

/** Wait until Postgres reports that `waiterPid` is waiting for one of `blockerPids`. */
export async function untilBlocked(
  observer: Db,
  waiterPid: number,
  ...blockerPids: number[]
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await observer.execute<{ blockers: number[] }>(
      sql`SELECT pg_blocking_pids(${waiterPid}::int) AS blockers`,
    );
    if (row?.blockers.some((pid) => blockerPids.includes(pid))) return;
    await delay(5);
  }
  throw new Error(`backend ${waiterPid} never waited for ${blockerPids.join(' or ')}`);
}

/**
 * Start-and-observe for a statement that either finishes on its own or blocks:
 * resolves as soon as one of the two is certain.
 */
export async function settledOrBlocked(
  statement: Promise<unknown>,
  observer: Db,
  waiterPid: number,
  blockerPid: number,
): Promise<'settled' | 'blocked'> {
  let settled = false;
  statement.then(
    () => (settled = true),
    () => (settled = true),
  );
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (settled) return 'settled';
    const [row] = await observer.execute<{ blocked: boolean }>(
      sql`SELECT ${blockerPid}::int = ANY (pg_blocking_pids(${waiterPid}::int)) AS blocked`,
    );
    if (row?.blocked) return 'blocked';
    await delay(5);
  }
  throw new Error(`backend ${waiterPid} neither finished nor waited for backend ${blockerPid}`);
}
