import { prospectSources, type Db, type Tx } from '@aptura/db';
import type { JobContext } from '../../core/jobs/handler.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { retryableTransaction } from '../../core/transaction.js';
import { createSource, importRecords, resolveIdentities } from './identity.js';
import { linkByEmail } from './outreach.js';
import { SEED_SOURCES } from './seed-data.js';
import { ensureBaselineTemplates } from './templates.js';

/**
 * Seeds the made-up sources once, then runs the dedup job to the end so the
 * Prospects page shows the designed merges right after a reset. Repeat-safe:
 * it does nothing when any source exists.
 */
export async function seedProspects(db: Db): Promise<void> {
  const seeded = await retryableTransaction(db, async (tx) => {
    const [existing] = await tx.select({ id: prospectSources.id }).from(prospectSources).limit(1);
    if (existing !== undefined) return false;
    await ensureBaselineTemplates(tx);
    for (const source of SEED_SOURCES) {
      const sourceId = await createSource(tx, {
        kind: source.kind,
        label: source.label,
        createdBy: null,
      });
      await importRecords(tx, { sourceId, rows: source.rows, actor: null });
    }
    return true;
  });
  if (!seeded) return;
  await runDedupToEnd(db);
}

/** Bounded passes until nothing is unchecked, then the link-by-email pass. */
export async function runDedupToEnd(db: Db, maxPasses = 20) {
  const totals = { merged: 0, queued: 0, blocked: 0, linked: 0 };
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const result = await resolveIdentities(db);
    totals.merged += result.merged;
    totals.queued += result.queued;
    totals.blocked += result.blocked;
    if (!result.more) break;
  }
  totals.linked = await linkByEmail(db);
  return totals;
}

/** The background job stops starting new chunks after this, well inside the worker's 60 s. */
export const DEDUP_BUDGET_MS = 40_000;
/** Prospects per transaction in the background job. */
export const DEDUP_CHUNK = 100;

/** Imports in one window share one dedup job. */
export const DEDUP_WINDOW_SECONDS = 10;

/**
 * Queues the background dedup job at most once per window. Every caller in the
 * same window gets the same job: same key, same payload (the window's start),
 * same delay. The job waits one window, so it starts after every record in its
 * window was imported; a record imported after a job ran is in a later window
 * and gets its own job.
 */
export function enqueueDedup(tx: Tx, now: Date = new Date()): Promise<string> {
  const windowMs = DEDUP_WINDOW_SECONDS * 1000;
  const bucket = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  return enqueueInTx(
    tx,
    'outreach.resolve_identities',
    { requestedAt: bucket },
    {
      delaySeconds: DEDUP_WINDOW_SECONDS,
      dedupeKey: `outreach.resolve_identities:${bucket.toISOString()}`,
    },
  );
}

export interface DedupSlice {
  merged: number;
  queued: number;
  blocked: number;
  linked: number;
  checked: number;
  /** Another pass held the merge lock, so this one did nothing. */
  busy: boolean;
  /** Unchecked prospects are left; the next run carries on from them. */
  more: boolean;
}

/**
 * One time-boxed run of the background dedup job. It never waits for the merge
 * lock: if another pass has it, it returns `busy` and changes nothing. It works
 * in small chunks and stops starting new ones once `budgetMs` has passed. The
 * cursor is `prospects.dedup_checked_at`: each chunk marks what it checked, so
 * the next run starts at the first prospect still unchecked.
 */
export async function runDedupSlice(
  db: Db,
  options: { budgetMs?: number; chunk?: number; now?: () => number } = {},
): Promise<DedupSlice> {
  const { budgetMs = DEDUP_BUDGET_MS, chunk = DEDUP_CHUNK, now = Date.now } = options;
  const totals: DedupSlice = {
    merged: 0,
    queued: 0,
    blocked: 0,
    linked: 0,
    checked: 0,
    busy: false,
    more: false,
  };
  const deadline = now() + budgetMs;
  let sawEnd = false;
  for (;;) {
    const result = await resolveIdentities(db, chunk, { tryLock: true });
    if (result.busy === true) {
      // On the first chunk, the lock holder is doing this work: a clean no-op. Later,
      // someone took the lock between chunks (an ops decision), so carry on next run.
      if (totals.checked === 0) totals.busy = true;
      else totals.more = true;
      return totals;
    }
    totals.merged += result.merged;
    totals.queued += result.queued;
    totals.blocked += result.blocked;
    totals.checked += result.checked;
    if (!result.more) {
      // One more chunk after the end picks up rows imported while the last one ran,
      // whose own jobs found the lock taken.
      if (sawEnd || result.checked === 0) break;
      sawEnd = true;
    } else {
      sawEnd = false;
    }
    if (now() >= deadline) {
      totals.more = true;
      return totals;
    }
  }
  totals.linked = await linkByEmail(db);
  return totals;
}

/**
 * The `outreach.resolve_identities` job. A busy lock is a success with nothing
 * done. Out of time with work left, it queues one follow-up, keyed on this job
 * so a repeat delivery queues the same follow-up, not a second one.
 */
export async function runDedupJob(
  ctx: Pick<JobContext, 'db' | 'log' | 'jobId'>,
  options: Parameters<typeof runDedupSlice>[1] = {},
): Promise<DedupSlice> {
  const totals = await runDedupSlice(ctx.db, options);
  ctx.log.info(totals, 'identities resolved');
  // Work left, or another pass held the lock: try again shortly, so records
  // already imported are not left unchecked until the next import.
  if (totals.more || totals.busy) {
    await retryableTransaction(ctx.db, (tx) =>
      enqueueInTx(
        tx,
        'outreach.resolve_identities',
        { requestedAt: new Date(0) },
        {
          delaySeconds: totals.busy ? 5 : 1,
          dedupeKey: `outreach.resolve_identities:continue:${ctx.jobId}`,
        },
      ),
    );
  }
  return totals;
}
