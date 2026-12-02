import { outboxMessages, prospects, type Db } from '@aptura/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../../core/jobs/handler.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { silentLogger } from '../../testing/logger.js';
import { enqueueDedup, runDedupJob, runDedupSlice } from './demo.js';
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
  it('queues one job for 1,000 imports in the same minute, and a new one next minute', async () => {
    const minute = Date.parse('2026-12-02T10:15:00.000Z');
    await db.transaction(async (tx) => {
      for (let i = 0; i < 1_000; i++)
        await enqueueDedup(tx, new Date(minute + ((i * 59) % 60_000)));
    });
    expect(await dedupJobs()).toHaveLength(1);
    // Separate transactions, as each import has its own.
    for (let i = 0; i < 5; i++)
      await db.transaction((tx) => enqueueDedup(tx, new Date(minute + i)));
    expect(await dedupJobs()).toHaveLength(1);
    await db.transaction((tx) => enqueueDedup(tx, new Date(minute + 60_000)));
    const jobs = await dedupJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs.map(({ payload }) => payload).sort((a, b) => (String(a) < String(b) ? -1 : 1)))
      .toMatchInlineSnapshot(`
      [
        {
          "requestedAt": "2026-12-02T10:15:00.000Z",
        },
        {
          "requestedAt": "2026-12-02T10:16:00.000Z",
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
    // The handler's payload is a minute, so it also queued that minute's sweep.
    expect(await dedupJobs()).toHaveLength(2);
  });
});

/** Runs queued dedup jobs the way the worker would, oldest first, until none is left. */
async function drain(options: { chunk?: number; now?: () => number } = {}) {
  const done = new Set<string>();
  for (let runs = 0; runs < 500; runs++) {
    const next = (await dedupJobs()).find(({ id }) => !done.has(id));
    if (next === undefined) return runs;
    done.add(next.id);
    const { requestedAt } = next.payload as { requestedAt: string };
    // The sweep's delay is in the past for the test: `at` is far after every minute.
    await runDedupJob(
      { db, log: silentLogger, jobId: next.id },
      { ...options, requestedAt: new Date(requestedAt), at: () => new Date('2100-01-01') },
    );
  }
  throw new Error('dedup jobs never ran out');
}

const person = (i: number) => ({
  sourceKey: `p${i}`,
  fullName: `Scale Person ${i}`,
  email: `scale.person.${i}@example.com`,
  employer: `Employer ${i % 37}`,
  title: 'Analyst',
  domains: ['finance'],
});

async function importAs(label: string, rows: ReturnType<typeof person>[], minute: Date) {
  await db.transaction(async (tx) => {
    const sourceId = await createSource(tx, { kind: 'conference_list', label, createdBy: null });
    await importRecords(tx, { sourceId, rows, actor: null });
    await enqueueDedup(tx, minute);
  });
}

describe('no record is missed', () => {
  it('dedups 300 imports in one minute through one job, its follow-ups and its sweep', async () => {
    await db.delete(outboxMessages);
    await runDedupSlice(db);
    const minute = new Date('2026-12-02T11:00:00.000Z');
    const people = Array.from({ length: 150 }, (_, i) => person(i));
    // The same 150 people from two sources: 300 imports, 150 exact-email merges due. (Kept small:
    // 1,000 imports took over 10 minutes in CI with the fuzzy scorer.)
    await importAs('Scale list A', people.slice(0, 75), minute);
    await importAs('Scale list B', people.slice(75), minute);
    await importAs('Scale list C', people, minute);
    expect(await dedupJobs()).toHaveLength(1);
    expect(await unchecked()).toBe(300);

    let clock = 0;
    const runs = await drain({ chunk: 30, now: () => (clock += 50_000) });
    expect(runs).toBeGreaterThan(2);
    expect(await unchecked()).toBe(0);
    // Every exact-email pair was merged: no two live prospects share an address. (The
    // fuzzy score may also merge a few look-alike made-up names, so live can be under 500.)
    const [counts] = await db.execute<{ live: number; emails: number }>(
      sql`SELECT count(*)::int AS live, count(DISTINCT primary_email)::int AS emails
          FROM prospects
          WHERE merged_into IS NULL AND erased_at IS NULL AND display_name LIKE 'Scale Person %'`,
    );
    expect(counts!.live).toBe(counts!.emails);
    expect(counts!.live).toBeLessThanOrEqual(150);
    expect(counts!.live).toBeGreaterThan(120);
  }, 600_000);

  it("merges a record imported after its minute's job already ran", async () => {
    await db.delete(outboxMessages);
    const minute = new Date('2026-12-02T12:00:00.000Z');
    await importAs('Late list A', [person(9_001)], minute);
    const [job] = await dedupJobs();
    await runDedupJob(
      { db, log: silentLogger, jobId: job!.id },
      { requestedAt: minute, at: () => new Date(minute.getTime() + 10_000) },
    );
    expect(await unchecked()).toBe(0);

    // Same minute, after the job finished: its key is taken, so no new job is queued.
    await importAs('Late list B', [person(9_001)], new Date(minute.getTime() + 30_000));
    expect(await unchecked()).toBe(1);
    const jobs = await dedupJobs();
    // The minute's job and the sweep it queued for 65 s after the minute started.
    expect(jobs).toHaveLength(2);
    const [sweep] = await db
      .select({ at: outboxMessages.availableAt })
      .from(outboxMessages)
      .where(sql`${outboxMessages.id} <> ${job!.id}`);
    expect(sweep).toBeDefined();

    await db.delete(outboxMessages).where(eq(outboxMessages.id, job!.id));
    await drain();
    expect(await unchecked()).toBe(0);
    const [late] = await db.execute<{ live: number }>(
      sql`SELECT count(*)::int AS live FROM prospects
          WHERE merged_into IS NULL AND primary_email = 'scale.person.9001@example.com'`,
    );
    expect(late?.live).toBe(1);
  });

  it('a busy sweep changes nothing and tries again a few seconds later', async () => {
    await db.delete(outboxMessages);
    await importAs('Busy list', [person(9_100)], new Date('2026-12-02T13:00:00.000Z'));
    await db.delete(outboxMessages);
    const before = await unchecked();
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
      const result = await runDedupJob({ db, log: silentLogger, jobId: 'sweep-1' });
      expect(result).toMatchObject({ busy: true, checked: 0, merged: 0 });
      expect(await unchecked()).toBe(before);
      expect(await dedupJobs()).toHaveLength(1);
    } finally {
      release();
      await holder;
    }
    await drain();
    expect(await unchecked()).toBe(0);
  });
});
