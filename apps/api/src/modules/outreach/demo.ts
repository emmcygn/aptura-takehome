import { prospectSources, type Db } from '@aptura/db';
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
