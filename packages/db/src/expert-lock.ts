import { and, asc, eq, inArray, is } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { Tx } from './client.js';
import { users } from './schema/index.js';

/*
 * The shared per-expert lock is the expert's `users` row. Everything that must
 * take turns for one expert meets there:
 *
 * - `lockExpertForPersonalData` and the attempt-limit trigger take it
 *   FOR NO KEY UPDATE, so they exclude each other;
 * - erasure takes it FOR UPDATE, so it excludes everything;
 * - the personal-data guard triggers take it FOR KEY SHARE, like a foreign key
 *   check, so they exclude only erasure.
 *
 * Lock order: see "Lock order" in docs/data-model.md.
 */

/** The expert's personal data was erased; nothing personal may be written again. */
export class ExpertErasedError extends Error {
  readonly expertId: string;

  constructor(expertId: string) {
    super(`The personal data of expert ${expertId} has been erased`);
    this.name = 'ExpertErasedError';
    this.expertId = expertId;
  }
}

/**
 * Take the shared lock for one expert until the transaction ends. Call it
 * before any other statement that touches the expert, whenever the transaction
 * writes personal data: then the write cannot land after an erasure.
 *
 * @throws ExpertErasedError if the expert has been erased. Drop the result;
 *   retrying never helps.
 */
export async function lockExpertForPersonalData(tx: Tx, expertId: string): Promise<void> {
  await lockExpertsForPersonalData(tx, [expertId]);
}

/**
 * The same for several experts. Locks them in ascending id order, whatever
 * order they are given in, so two callers cannot deadlock. Pass every expert
 * the transaction will touch in one call.
 */
export async function lockExpertsForPersonalData(tx: Tx, expertIds: string[]): Promise<void> {
  assertTransaction(tx);
  if (expertIds.length === 0) return;
  const rows = await tx
    .select({ id: users.id, anonymizedAt: users.anonymizedAt })
    .from(users)
    .where(and(inArray(users.id, expertIds), eq(users.role, 'expert')))
    .orderBy(asc(users.id))
    .for('no key update');
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const expertId of expertIds) {
    const row = byId.get(expertId.toLowerCase());
    if (!row) throw new Error(`No expert with id ${expertId}`);
    if (row.anonymizedAt !== null) throw new ExpertErasedError(row.id);
  }
}

/**
 * The types already reject a plain `Db`; this catches a cast. It cannot tell a
 * live transaction from one whose callback has already returned.
 */
export function assertTransaction(tx: unknown): void {
  if (!is(tx, PgTransaction)) {
    throw new Error('This must run inside db.transaction(...): pass its transaction, not the Db');
  }
}
