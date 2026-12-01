import { createHash, randomUUID } from 'node:crypto';
import { jobDedupeKeys, type Db } from '@aptura/db';
import type { DedupeStore } from '@aptura/ports';
import { and, eq, sql } from 'drizzle-orm';
import { retryableTransaction } from '../transaction.js';

export const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');

/** Short-lived adapter dedupe. Transactional producers use the outbox's mutation key. */
export class PgDedupeStore implements DedupeStore {
  constructor(private readonly db: Db) {}

  claim(key: string, ttlSeconds: number, fingerprint: string): Promise<string | false> {
    return retryableTransaction(this.db, async (tx) => {
      const keyHash = hashKey(key);
      const token = randomUUID();
      const expiresAt = sql`clock_timestamp() + make_interval(secs => ${ttlSeconds})`;
      const [claimed] = await tx
        .insert(jobDedupeKeys)
        .values({ keyHash, expiresAt, token, fingerprint })
        .onConflictDoUpdate({
          target: jobDedupeKeys.keyHash,
          set: { expiresAt, token, fingerprint },
          setWhere: sql`${jobDedupeKeys.expiresAt} <= clock_timestamp()`,
        })
        .returning({ token: jobDedupeKeys.token });
      if (claimed !== undefined) return claimed.token;
      const [current] = await tx
        .select({ fingerprint: jobDedupeKeys.fingerprint })
        .from(jobDedupeKeys)
        .where(eq(jobDedupeKeys.keyHash, keyHash));
      if (current?.fingerprint !== fingerprint) throw new Error('conflicting job key');
      return false;
    });
  }

  async release(key: string, token: string): Promise<void> {
    await this.db
      .delete(jobDedupeKeys)
      .where(and(eq(jobDedupeKeys.keyHash, hashKey(key)), eq(jobDedupeKeys.token, token)));
  }
}
