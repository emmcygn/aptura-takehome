import { setTimeout as sleep } from 'node:timers/promises';
import { RecoveryLeaseLostError, type Db, type Tx } from '@aptura/db';
import type { BlobStore } from '@aptura/ports';
import { sql, type SQL } from 'drizzle-orm';
import { withWorkerDeadline, WorkerDeadlineError } from './jobs/worker-deadline.js';
import type { RecoveryHook } from './hooks.js';
import { recoveryPassFence, type RecoveryFence } from './recovery/fence.js';
import type { AppLogger } from './logger.js';
import { extendPdfArtifactClaim, finishPdfArtifactClaim } from './fake-providers/store.js';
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
  fence?: RecoveryFence,
): Promise<number> {
  signal.throwIfAborted();
  const write = <T>(work: (database: Db | Tx) => Promise<T>) =>
    fence === undefined ? work(db) : fence.write(work);
  const claimDue = (database: Pick<Db, 'execute'>) =>
    database.execute<{
      storage_key: string;
      retry_delete: boolean;
      cleanup_token: string;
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
        cleanup_token = gen_random_uuid(), next_cleanup_at = clock_timestamp() + interval '5 minutes'
    FROM due WHERE artifact.storage_key = due.storage_key
    RETURNING artifact.storage_key, artifact.retry_delete, artifact.cleanup_token
  `);
  const rows = await write(claimDue);
  const results = await Promise.allSettled(
    rows.map(async ({ storage_key: key, retry_delete: unknownPut, cleanup_token: token }) => {
      const claim = { key, token, unknownPut };
      try {
        signal.throwIfAborted();
        if ((await blob.head(key, signal)) !== undefined) {
          if (!(await write((database) => extendPdfArtifactClaim(database, claim)))) return;
          signal.throwIfAborted();
          await blob.delete(key, signal);
        }
      } catch (error) {
        if (!signal.aborted && !(error instanceof RecoveryLeaseLostError)) {
          await write((database) => finishPdfArtifactClaim(database, claim, false));
        }
        throw error;
      }
      signal.throwIfAborted();
      await write((database) => finishPdfArtifactClaim(database, claim, true));
    }),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  return rows.length;
}

export const OBJECT_CLEANUP_SCHEDULE = {
  name: 'objects.cleanup',
  intervalMs: 10_000,
  batchSize: 64,
};

export function objectCleanupRun(blob: Pick<BlobStore, 'delete' | 'head'>): RecoveryHook['run'] {
  return async ({ db, limit, signal }) => {
    const fence = recoveryPassFence(signal);
    const batchSignal = () => AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    // Per-key claims govern storage side effects and retries. Every claim
    // change also requires a live recovery pass.
    let pdfFailed = false;
    try {
      await cleanUpFakePdfs(db, blob, batchSignal(), fence);
    } catch {
      pdfFailed = true;
    }
    signal.throwIfAborted();
    await cleanUpUploads(db, blob, { limit, signal: batchSignal(), fence });
    if (pdfFailed) throw new Error('Fake PDF cleanup did not finish its batch');
  };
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
