import { outboxMessages, prospects, type Db } from '@aptura/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../../core/jobs/handler.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { silentLogger } from '../../testing/logger.js';
import { DEDUP_WINDOW_SECONDS, enqueueDedup, runDedupJob, runDedupSlice } from './demo.js';
import { handlers } from './handlers.js';
import { createSource, importRecords, MERGE_LOCK } from './identity.js';
import { SEED_SOURCES } from './seed-data.js';

/* Real Postgres. The scale fixes for the background dedup job (scale plan N1 and N2). */

const database = useTestDatabase();
let db: Db;

const dedupJobs = () =>
  db
    .select({ id: outboxMessages.id, payload: outboxMessages.payload })
    .from(outboxMessages)
    .where(eq(outboxMessages.jobName, 'outreach.resolve_identities'));

const unchecked = async () =>
  (
    await db
      .select({ id: prospects.id })
      .from(prospects)
      .where(
        and(
          isNull(prospects.dedupCheckedAt),
          isNull(prospects.mergedInto),
          isNull(prospects.erasedAt),
        ),
      )
  ).length;

async function importSeedSources() {
  await db.transaction(async (tx) => {
    for (const source of SEED_SOURCES) {
      const sourceId = await createSource(tx, {
        kind: source.kind,
        label: source.label,
        createdBy: null,
      });
      await importRecords(tx, { sourceId, rows: source.rows, actor: null });
    }
  });
}

beforeAll(() => {
  db = database.db;
  // Registers the job definitions.
  createTestApp(db);
});

describe('queueing the dedup job', () => {
  it('queues one delayed job for 1,000 imports in the same window, and a new one next window', async () => {
    const start = Date.parse('2026-12-02T10:15:00.000Z');
    const windowMs = DEDUP_WINDOW_SECONDS * 1000;
    await db.transaction(async (tx) => {
      for (let i = 0; i < 1_000; i++)
        await enqueueDedup(tx, new Date(start + ((i * 59) % windowMs)));
    });
    expect(await dedupJobs()).toHaveLength(1);
    // Separate transactions, as each import has its own.
    for (let i = 0; i < 5; i++) await db.transaction((tx) => enqueueDedup(tx, new Date(start + i)));
    expect(await dedupJobs()).toHaveLength(1);
    await db.transaction((tx) => enqueueDedup(tx, new Date(start + windowMs)));
    const jobs = await dedupJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs.map(({ payload }) => payload).sort((a, b) => (String(a) < String(b) ? -1 : 1)))
      .toMatchInlineSnapshot(`
      [
        {
          "requestedAt": "2026-12-02T10:15:00.000Z",
        },
        {
          "requestedAt": "2026-12-02T10:15:10.000Z",
        },
      ]
    `);
    await db.delete(outboxMessages);
  });
});

describe('the time-boxed dedup run', () => {
  it('does nothing, and succeeds, when another pass holds the merge lock', async () => {
    await importSeedSources();
    const before = await unchecked();
    expect(before).toBeGreaterThan(0);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${MERGE_LOCK})`);
      locked();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await held;
    try {
      const started = Date.now();
      const result = await runDedupSlice(db);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(result).toMatchObject({ busy: true, more: false, checked: 0, merged: 0 });
      expect(await unchecked()).toBe(before);
    } finally {
      release();
      await holder;
    }
  });

  it('stops when its time is up and the next run carries on from where it stopped', async () => {
    const total = await unchecked();
    // A clock that jumps past the budget after every chunk.
    let clock = 0;
    const now = () => (clock += 50_000);
    const first = await runDedupSlice(db, { chunk: 3, now });
    expect(first).toMatchObject({ busy: false, more: true, checked: 3, linked: 0 });
    expect(await unchecked()).toBeLessThanOrEqual(total - 1);
    expect(await unchecked()).toBeGreaterThan(0);

    let runs = 1;
    let result = first;
    let checked = first.checked;
    while (result.more) {
      result = await runDedupSlice(db, { chunk: 3, now });
      checked += result.checked;
      runs += 1;
      expect(runs).toBeLessThan(100);
    }
    expect(await unchecked()).toBe(0);
    expect(runs).toBeGreaterThan(2);
    // Each prospect was checked once (merged ones are folded into their survivor).
    expect(checked).toBeLessThanOrEqual(total);
    // Nothing left: a fresh run with plenty of time is a clean no-op.
    expect(await runDedupSlice(db)).toMatchObject({ busy: false, more: false, checked: 0 });
  });

  it('queues one follow-up job when it runs out of time, and none when it finishes', async () => {
    await db.delete(outboxMessages);
    const ctx = { db, log: silentLogger, jobId: 'job-1' };
    expect(await runDedupJob(ctx)).toMatchObject({ more: false });
    expect(await dedupJobs()).toHaveLength(0);

    await importSeedSources();
    let clock = 0;
    const now = () => (clock += 50_000);
    expect(await runDedupJob(ctx, { chunk: 2, now })).toMatchObject({ more: true });
    // A repeat delivery of the same job queues the same follow-up.
    expect(await runDedupJob(ctx, { chunk: 2, now })).toMatchObject({ more: true });
    const jobs = await dedupJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({ requestedAt: new Date(0).toISOString() });

    // The registered handler is the same job with the real budget, and finishes the rest.
    await handlers['outreach.resolve_identities']!({ requestedAt: new Date().toISOString() }, {
      ...ctx,
      jobId: 'job-2',
    } as unknown as JobContext);
    expect(await unchecked()).toBe(0);
    expect(await dedupJobs()).toHaveLength(1);
  });
});
