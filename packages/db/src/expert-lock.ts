import { asc, inArray, is } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { Tx } from './client.js';
import { users } from './schema/index.js';

/** The expert's personal data was erased; nothing personal may be written again. */
export class ExpertErasedError extends Error {
  readonly expertId: string;

  constructor(expertId: string) {
    super('The expert’s personal data has been erased');
    this.name = 'ExpertErasedError';
    this.expertId = expertId;
  }
}

/**
 * Lock one expert for personal-data writes. Use the plural helper when the
 * same transaction has other user references.
 *
 * @throws ExpertErasedError if the expert has been erased.
 */
export async function lockExpertForPersonalData(tx: Tx, expertId: string): Promise<void> {
  await lockExpertsForPersonalData(tx, [expertId]);
}

/**
 * Call once, before locking or writing other rows. Pass every expert being
 * written with FOR UPDATE, and users referenced only by FKs (such as an ops
 * event actor) in referenceOnlyUserIds. Pass users whose non-key fields
 * authorize the write in shareUserIds. All users are locked in one ID order
 * at the strongest required mode. See the lock order in docs/data-model.md.
 */
export async function lockExpertsForPersonalData(
  tx: Tx,
  expertIds: readonly string[],
  referenceOnlyUserIds: readonly string[] = [],
  shareUserIds: readonly string[] = [],
): Promise<void> {
  const rows = await lockUserRows(tx, expertIds, referenceOnlyUserIds, shareUserIds);
  for (const expertId of expertIds) {
    const row = rows.get(expertId.toLowerCase());
    if (row?.role !== 'expert') throw new Error('No expert with the requested ID');
    if (row.anonymizedAt !== null) throw new ExpertErasedError(row.id);
  }
  for (const id of [...referenceOnlyUserIds, ...shareUserIds]) {
    if (!rows.has(id.toLowerCase())) throw new Error('A referenced user does not exist');
  }
}

/** Used by erasure as well, which must be able to lock an already erased row. */
export async function lockUserRows(
  tx: Tx,
  updateIds: readonly string[],
  referenceOnlyIds: readonly string[],
  shareIds: readonly string[] = [],
) {
  assertTransaction(tx);
  type Strength = 'update' | 'share' | 'key share';
  const strengths = new Map<string, Strength>();
  for (const id of referenceOnlyIds) strengths.set(id.toLowerCase(), 'key share');
  for (const id of shareIds) strengths.set(id.toLowerCase(), 'share');
  for (const id of updateIds) strengths.set(id.toLowerCase(), 'update');
  const batches: { strength: Strength; ids: string[] }[] = [];
  for (const [id, strength] of [...strengths].sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid user ID');
    }
    const last = batches.at(-1);
    if (last?.strength === strength) last.ids.push(id);
    else batches.push({ strength, ids: [id] });
  }
  const lockedRows = new Map<
    string,
    Pick<typeof users.$inferSelect, 'id' | 'role' | 'anonymizedAt'>
  >();
  for (const { strength, ids } of batches) {
    const rows = await tx
      .select({ id: users.id, role: users.role, anonymizedAt: users.anonymizedAt })
      .from(users)
      .where(inArray(users.id, ids))
      .orderBy(asc(users.id))
      .for(strength);
    for (const row of rows) lockedRows.set(row.id, row);
  }
  return lockedRows;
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
