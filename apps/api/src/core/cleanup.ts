import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '@aptura/db';
import { sql, type SQL } from 'drizzle-orm';
import type { AppLogger } from './logger.js';

const BATCH_SIZE = 1_000;
const MAX_BATCHES_PER_TABLE = 10;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Which rows can go; the table is called `old`. Documented in
 * docs/data-model.md, so change both together. Unsent outbox rows never go.
 */
const RULES: readonly { table: string; where: SQL }[] = [
  {
    // Preserve receipts while replay can find the job. UUID lookup uses the
    // outbox primary key. Historical direct deliveries can have text IDs.
    table: 'processed_jobs',
    where: sql`old.processed_at < now() - interval '30 days'
      AND NOT EXISTS (
        SELECT 1 FROM outbox_messages o
        WHERE o.id = CASE WHEN old.job_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN old.job_id::uuid END
      )`,
  },
  {
    // Keep unresolved jobs, even when the queue no longer has the message.
    table: 'outbox_messages',
    where: sql`old.completed_at < now() - interval '30 days'
      AND coalesce(old.sent_at, old.completed_at) < now() - interval '30 days'`,
  },
  { table: 'job_dedupe_keys', where: sql`old.expires_at < now()` },
  { table: 'rate_limits', where: sql`old.expires_at < now()` },
  {
    // Both envelopes and pending PDF reservations carry signedPdfKey.
    // Keep those keys discoverable for erasure and durable object cleanup.
    table: 'fake_provider_states',
    where: sql`old.created_at < now() - interval '90 days' AND NOT old.value ? 'signedPdfKey'
      AND NOT EXISTS (SELECT 1 FROM contracts c WHERE c.esign_provider = 'fake' AND c.esign_reference = old.ref)
      AND NOT EXISTS (SELECT 1 FROM identity_verifications v WHERE v.provider = 'fake' AND v.provider_reference = old.ref)`,
  },
  { table: 'sessions', where: sql`old.expires_at < now() - interval '30 days'` },
];

/**
 * Deletes rows that are past their retention, in small batches so that it
 * never holds many locks. Safe to run in several workers at once, and while
 * the rows are in use: a row that changes meanwhile is left for the next run.
 * Returns how many rows went, by table.
 */
export async function cleanUp(db: Db, signal?: AbortSignal): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {};
  for (const rule of RULES) {
    const table = sql.identifier(rule.table);
    let total = 0;
    let batch: number;
    for (let batches = 0; batches < MAX_BATCHES_PER_TABLE && !signal?.aborted; batches += 1) {
      const rows = await db.execute(sql`
        DELETE FROM ${table} WHERE ctid = ANY(ARRAY(
          SELECT old.ctid FROM ${table} AS old
          WHERE ${rule.where}
          LIMIT ${BATCH_SIZE}
          FOR UPDATE OF old SKIP LOCKED
        ))
        RETURNING 1
      `);
      batch = rows.length;
      total += batch;
      if (batch < BATCH_SIZE) break;
    }
    if (total > 0) deleted[rule.table] = total;
    if (signal?.aborted) return deleted;
  }
  return deleted;
}

/** Cleans up now and then every hour, until `signal` aborts. */
export async function runCleanup(
  deps: { db: Db; log: AppLogger },
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const deleted = await cleanUp(deps.db, signal);
      if (Object.keys(deleted).length > 0) deps.log.info({ deleted }, 'cleanup done');
    } catch (error) {
      deps.log.error({ err: error }, 'cleanup failed; will retry in an hour');
    }
    await sleep(HOUR_MS, undefined, { signal }).catch(() => undefined);
  }
}
