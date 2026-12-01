import { createHash } from 'node:crypto';
import { jobDedupeKeys, type Db, type Tx } from '@aptura/db';
import type { DedupeStore } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';

const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

/**
 * True if this call claimed the key. The whole claim is one statement, so of
 * any number of concurrent calls exactly one wins. Inside a transaction the
 * claim is only kept if the transaction commits; competing claims wait for it.
 */
export async function claimDedupeKey(
  tx: Db | Tx,
  key: string,
  ttlSeconds: number,
): Promise<boolean> {
  // clock_timestamp(), not now(): this may have waited a while for another claim.
  const expiresAt = sql`clock_timestamp() + make_interval(secs => ${ttlSeconds})`;
  const claimed = await tx
    .insert(jobDedupeKeys)
    .values({ keyHash: hashKey(key), expiresAt })
    .onConflictDoUpdate({
      target: jobDedupeKeys.keyHash,
      set: { expiresAt },
      setWhere: sql`${jobDedupeKeys.expiresAt} <= clock_timestamp()`,
    })
    .returning({ keyHash: jobDedupeKeys.keyHash });
  return claimed.length > 0;
}

/** Dedupe keys shared by every API and worker process. */
export class PgDedupeStore implements DedupeStore {
  constructor(private readonly db: Db) {}

  claim(key: string, ttlSeconds: number): Promise<boolean> {
    return claimDedupeKey(this.db, key, ttlSeconds);
  }

  async release(key: string): Promise<void> {
    await this.db.delete(jobDedupeKeys).where(eq(jobDedupeKeys.keyHash, hashKey(key)));
  }
}
