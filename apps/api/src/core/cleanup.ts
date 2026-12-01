import { setTimeout as sleep } from 'node:timers/promises';
import { fakePdfArtifacts, type Db } from '@aptura/db';
import type { BlobStore } from '@aptura/ports';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { withWorkerDeadline, WorkerDeadlineError } from './jobs/worker-deadline.js';
import type { RecoveryHook } from './hooks.js';
import type { AppLogger } from './logger.js';
import { cleanUpUploads } from './upload-cleanup.js';

const BATCH_SIZE = 1_000;
const MAX_BATCHES_PER_TABLE = 10;
// Leave time for the last batch to settle before the emergency deadline.
const CLEANUP_BATCH_BUDGET_MS = 75_000;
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
    // Keep promoted keys discoverable for erasure and signed evidence.
    table: 'fake_provider_states',
    where: sql`old.created_at < now() - interval '90 days' AND NOT old.value ? 'signedPdfKey'
      AND NOT EXISTS (SELECT 1 FROM fake_pdf_artifacts a WHERE a.envelope_ref = old.ref)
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
  const stopStartingAt = performance.now() + CLEANUP_BATCH_BUDGET_MS;
  const shouldStop = () => signal?.aborted || performance.now() >= stopStartingAt;
  for (const rule of RULES) {
    const table = sql.identifier(rule.table);
    let total = 0;
    let batch: number;
    for (let batches = 0; batches < MAX_BATCHES_PER_TABLE && !shouldStop(); batches += 1) {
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
    if (shouldStop()) return deleted;
  }
  return deleted;
}

/**
 * Claim due keys and fence promotion before external I/O. A crashed claim is
 * retried. S3 can still finish an ambiguous PUT after client cancellation, so
 * retain those keys and repeat deletion even after a successful response.
 */
export async function cleanUpFakePdfs(
  db: Db,
  blob: Pick<BlobStore, 'delete' | 'head'>,
  signal: AbortSignal,
): Promise<number> {
  signal.throwIfAborted();
  const rows = await db.execute<{
    storage_key: string;
    retry_delete: boolean;
    lease_until: string;
    within_upload_window: boolean;
  }>(sql`
    WITH due AS MATERIALIZED (
      SELECT artifact.storage_key FROM fake_pdf_artifacts AS artifact
      WHERE artifact.next_cleanup_at <= now()
        AND NOT EXISTS (SELECT 1 FROM files WHERE files.storage_key = artifact.storage_key)
      ORDER BY artifact.next_cleanup_at, artifact.storage_key
      LIMIT 8 FOR UPDATE OF artifact SKIP LOCKED
    )
    UPDATE fake_pdf_artifacts AS artifact
    SET cleanup_ref = coalesce(artifact.cleanup_ref, artifact.envelope_ref),
        envelope_ref = NULL, can_promote = false,
        next_cleanup_at = now() + interval '5 minutes'
    FROM due WHERE artifact.storage_key = due.storage_key
    RETURNING artifact.storage_key, artifact.retry_delete,
      artifact.next_cleanup_at::text AS lease_until,
      artifact.upload_until > clock_timestamp() AS within_upload_window
  `);
  const results = await Promise.allSettled(
    rows.map(async ({ storage_key, retry_delete, lease_until, within_upload_window }) => {
      const stillHeld = and(
        eq(fakePdfArtifacts.storageKey, storage_key),
        sql`${fakePdfArtifacts.nextCleanupAt} = ${lease_until}::timestamptz`,
      );
      try {
        signal.throwIfAborted();
        if ((await blob.head(storage_key, signal)) !== undefined) {
          signal.throwIfAborted();
          await blob.delete(storage_key, signal);
        }
      } catch (error) {
        if (!signal.aborted) {
          // The batch stopped handling this key. Requeue it behind older due work.
          await db
            .update(fakePdfArtifacts)
            .set({ nextCleanupAt: sql`clock_timestamp()` })
            .where(stillHeld);
        }
        throw error;
      }
      signal.throwIfAborted();
      if (retry_delete) {
        await db
          .update(fakePdfArtifacts)
          .set({
            // An early erasure probe may finish before the reserved PUT.
            // Check again at the end of that window before switching to daily probes.
            nextCleanupAt: within_upload_window
              ? sql`greatest(${fakePdfArtifacts.uploadUntil}, clock_timestamp())`
              : sql`clock_timestamp() + interval '1 day'`,
          })
          .where(stillHeld);
      } else {
        await db.delete(fakePdfArtifacts).where(stillHeld);
      }
    }),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  return rows.length;
}

export function uploadCleanupHook(blob: Pick<BlobStore, 'delete' | 'head'>): RecoveryHook {
  return {
    name: 'uploads.cleanup',
    intervalMs: 60_000,
    batchSize: 8,
    run: ({ db, limit, signal }) =>
      cleanUpUploads(db, blob, { limit, signal, stagingPutCompletionMs: null }),
  };
}

/** Use the existing object cleanup loop until a database lease can back the recovery runner. */
export async function runObjectCleanup(
  deps: { db: Db; blob: Pick<BlobStore, 'delete' | 'head'>; log: AppLogger },
  signal: AbortSignal,
): Promise<void> {
  const uploads = uploadCleanupHook(deps.blob);
  while (!signal.aborted) {
    const runBatch = async (name: string, run: (signal: AbortSignal) => Promise<unknown>) => {
      try {
        await withWorkerDeadline(35_000, (deadline) =>
          run(AbortSignal.any([signal, deadline, AbortSignal.timeout(20_000)])),
        );
      } catch (error) {
        if (error instanceof WorkerDeadlineError) throw error;
        if (!signal.aborted) deps.log.warn({ cleanup: name }, 'object cleanup failed; will retry');
      }
    };
    await runBatch('fake PDFs', (batchSignal) => cleanUpFakePdfs(deps.db, deps.blob, batchSignal));
    if (signal.aborted) return;
    await runBatch(uploads.name, (batchSignal) =>
      uploads.run({ db: deps.db, limit: uploads.batchSize, signal: batchSignal }),
    );
    await sleep(uploads.intervalMs, undefined, { signal }).catch(() => undefined);
  }
}

/** Cleans up now and then every hour, until `signal` aborts. */
export async function runCleanup(
  deps: { db: Db; log: AppLogger },
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const deleted = await withWorkerDeadline(90_000, (deadline) =>
        cleanUp(deps.db, AbortSignal.any([signal, deadline])),
      );
      if (Object.keys(deleted).length > 0) deps.log.info({ deleted }, 'cleanup done');
    } catch (error) {
      if (error instanceof WorkerDeadlineError) throw error;
      deps.log.error({ err: error }, 'cleanup failed; will retry in an hour');
    }
    await sleep(HOUR_MS, undefined, { signal }).catch(() => undefined);
  }
}
