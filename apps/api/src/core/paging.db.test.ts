import { prospects } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { listQuarantine } from '../modules/outreach/intake/queries.js';
import { listProspects } from '../modules/outreach/queries.js';
import { useTestDatabase } from '../testing/database.js';
import { COUNT_CAP, MAX_PAGE_LIMIT } from './paging.js';

/*
 * Paging and search against real Postgres, on two of the biggest lists: about 2,000 prospects
 * and 2,000 intake records. Sort keys repeat (four rows per timestamp) and carry microseconds,
 * so the id tie-breaker and the exact cursor both have to work.
 */

const database = useTestDatabase();
const PEOPLE = 2_000;
const RECORDS = 2_000;

beforeAll(async () => {
  const { db } = database;
  await db.execute(sql`
    INSERT INTO prospects (id, display_name, status, first_seen_at)
    SELECT gen_random_uuid(),
      CASE WHEN n % 50 = 0 THEN 'Zebedee 50%_off ' || n ELSE 'Scale Person ' || n END,
      CASE WHEN n % 3 = 0 THEN 'contacted' ELSE 'new' END,
      timestamptz '2026-11-01 00:00:00+00' + (n / 4) * interval '7 microseconds'
    FROM generate_series(1, ${PEOPLE}) AS n`);
  // Twenty merged-away IDs: never listed, and counted on their own. None of the search rows,
  // so the search test always finds all of them (the IDs are random).
  await db.execute(sql`
    UPDATE prospects SET merged_into = (SELECT id FROM prospects ORDER BY id LIMIT 1)
    WHERE id IN (SELECT id FROM prospects WHERE display_name NOT LIKE 'Zebedee%'
      ORDER BY id DESC LIMIT 20)`);
  await db.execute(sql`
    INSERT INTO intake_records
      (id, source, source_record_key, schema_version, received_at, status, held_payload, last_received_at)
    SELECT gen_random_uuid(),
      (ARRAY['webhook', 'csv'])[1 + n % 2],
      encode(sha256(convert_to('record-' || n, 'UTF8')), 'hex'),
      1, now(),
      CASE WHEN n % 5 = 0 THEN 'rejected' ELSE 'quarantined' END,
      CASE WHEN n % 5 = 0 THEN NULL ELSE '{"name": "made-up"}'::jsonb END,
      timestamptz '2026-11-01 00:00:00+00' + (n / 4) * interval '3 microseconds'
    FROM generate_series(1, ${RECORDS}) AS n`);
});

async function everyProspect(input: { search?: string; status?: string; limit?: number }) {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await listProspects(database.db, { ...input, cursor });
    expect(page.items.length).toBeLessThanOrEqual(Math.min(input.limit ?? 50, MAX_PAGE_LIMIT));
    seen.push(...page.items.map(({ id }) => id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor !== undefined && pages < 200);
  return { seen, pages };
}

describe('prospects at scale', () => {
  it('pages through every live person once, newest first, with ties broken by id', async () => {
    const expected = await database.db.execute<{ id: string }>(sql`
      SELECT id FROM prospects WHERE merged_into IS NULL ORDER BY first_seen_at DESC, id DESC`);
    const { seen, pages } = await everyProspect({ limit: 100 });
    expect(seen).toHaveLength(PEOPLE - 20);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expected.map(({ id }) => id));
    expect(pages).toBe(Math.ceil((PEOPLE - 20) / 100));
  });

  it('caps the page at 100 whatever the caller asks for, and counts the total', async () => {
    const first = await listProspects(database.db, { limit: 5_000 });
    expect(first.items).toHaveLength(MAX_PAGE_LIMIT);
    expect(first.total).toEqual({ count: PEOPLE - 20, exact: true });
    expect(first.mergedIds).toEqual({ count: 20, exact: true });
    expect(COUNT_CAP).toBeGreaterThan(PEOPLE);
    const next = await listProspects(database.db, { cursor: first.nextCursor ?? undefined });
    expect(next.total).toBeNull();
  });

  it('searches names on the server, with % and _ matched literally, across pages', async () => {
    const { seen } = await everyProspect({ search: 'Zebedee 50%_', limit: 7 });
    expect(seen).toHaveLength(PEOPLE / 50);
    const literal = await listProspects(database.db, { search: '%' });
    expect(literal.total).toEqual({ count: PEOPLE / 50, exact: true });
    const nobody = await listProspects(database.db, { search: 'Nobody By This Name' });
    expect(nobody).toMatchObject({ items: [], nextCursor: null, total: { count: 0 } });
  });

  it('filters by status before the limit', async () => {
    const { seen } = await everyProspect({ status: 'contacted', limit: 100 });
    const [row] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM prospects WHERE merged_into IS NULL AND status = 'contacted'`);
    expect(seen).toHaveLength(row?.n ?? -1);
  });

  it('neither repeats nor skips a row when new people arrive between pages', async () => {
    const first = await listProspects(database.db, { limit: 100 });
    await database.db.insert(prospects).values(
      Array.from({ length: 30 }, (_, n) => ({
        displayName: `Late Arrival ${n}`,
        firstSeenAt: new Date('2026-12-01T00:00:00Z'),
      })),
    );
    const rest = [...first.items.map(({ id }) => id)];
    let cursor = first.nextCursor ?? undefined;
    while (cursor !== undefined) {
      const page = await listProspects(database.db, { limit: 100, cursor });
      rest.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor ?? undefined;
    }
    expect(new Set(rest).size).toBe(rest.length);
    expect(rest).toHaveLength(PEOPLE - 20);
  });

  it('uses the new index for the first page (not a sort of the whole table)', async () => {
    await database.db.execute(sql`ANALYZE prospects`);
    const plan = await database.db.execute<{ 'QUERY PLAN': string }>(sql`
      EXPLAIN SELECT id FROM prospects WHERE merged_into IS NULL
      ORDER BY first_seen_at DESC, id DESC LIMIT 51`);
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
      'prospects_live_first_seen_idx',
    );
  });
});

describe('intake quarantine at scale', () => {
  it('pages through every quarantined record once, newest first', async () => {
    const expected = await database.db.execute<{ id: string }>(sql`
      SELECT id FROM intake_records WHERE status = 'quarantined'
      ORDER BY last_received_at DESC, id DESC`);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listQuarantine(database.db, { limit: 100, cursor });
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(expected.map(({ id }) => id));
    expect(seen).toHaveLength((RECORDS * 4) / 5);
  });

  it('filters by source before the limit and totals per filter', async () => {
    const webhook = await listQuarantine(database.db, { source: 'webhook', limit: 100 });
    expect(webhook.items.every((row) => row.source === 'webhook')).toBe(true);
    const [row] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM intake_records
      WHERE status = 'quarantined' AND source = 'webhook'`);
    expect(webhook.total).toEqual({ count: row?.n, exact: true });
  });

  it('refuses a cursor it did not write', async () => {
    await expect(listQuarantine(database.db, { cursor: 'not-a-cursor' })).rejects.toMatchObject({
      reason: 'invalid_cursor',
    });
  });
});
