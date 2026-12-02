import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from './errors/app-error.js';
import {
  clampLimit,
  containsPattern,
  decodeCursor,
  encodeCursor,
  keysetAfter,
  keysetOrder,
  MAX_PAGE_LIMIT,
  pageFields,
  toPage,
  type Keyset,
} from './paging.js';

const dialect = new PgDialect();
const keyset: Keyset = {
  sort: sql.raw('t.created_at'),
  cast: 'timestamptz',
  id: sql.raw('t.id'),
  direction: 'desc',
};

type Row = { pageKey: string; id: string };
const rows: Row[] = Array.from({ length: 7 }, (_, n) => ({
  // Two rows share each sort key, so the id has to break the tie.
  pageKey: `2026-12-0${Math.floor(n / 2) + 1} 10:00:00.123456+00`,
  id: `0198b3c4-0000-7000-8000-00000000000${n}`,
}));

/** Pages through `rows` the way a keyset query would, using only the cursor. */
function pageThrough(limit: number) {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const after = cursor === undefined ? undefined : decodeCursor(cursor);
    const rest =
      after === undefined
        ? rows
        : rows.filter(
            (row) => row.pageKey > after[0] || (row.pageKey === after[0] && row.id > after[1]),
          );
    const page = toPage(rest.slice(0, limit + 1), limit, (row) => [row.pageKey, row.id]);
    seen.push(...page.items.map(({ id }) => id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor !== undefined && pages < 100);
  return { seen, pages };
}

describe('cursor paging', () => {
  it('reads every row once, in order, whatever the page size', () => {
    for (const limit of [1, 2, 3, 6, 7, 50]) {
      const { seen, pages } = pageThrough(limit);
      expect(seen).toEqual(rows.map(({ id }) => id));
      expect(new Set(seen).size).toBe(rows.length);
      expect(pages).toBe(Math.max(1, Math.ceil(rows.length / limit)));
    }
  });

  it('has no next cursor on the last page, even when it is exactly full', () => {
    expect(toPage(rows.slice(0, 3), 3, (row) => [row.pageKey, row.id]).nextCursor).toBeNull();
    expect(toPage(rows.slice(0, 4), 3, (row) => [row.pageKey, row.id]).nextCursor).not.toBeNull();
  });

  it('round-trips the sort key exactly, microseconds included', () => {
    const cursor = encodeCursor('2026-12-02 10:00:00.123456+00', rows[0]!.id);
    expect(decodeCursor(cursor)).toEqual(['2026-12-02 10:00:00.123456+00', rows[0]!.id]);
  });

  it('refuses a cursor it did not write with a 400', () => {
    for (const bad of ['nonsense', encodeCursor('x', '').slice(0, 5), 'W10', 'eyJhIjoxfQ']) {
      expect(() => decodeCursor(bad)).toThrow(AppError);
    }
  });

  it('builds a row comparison in the order direction', () => {
    const where = keysetAfter(keyset, encodeCursor('2026-12-02', rows[0]!.id));
    const query = dialect.sqlToQuery(where!);
    expect(query.sql).toBe('(t.created_at, t.id) < ($1::timestamptz, $2::uuid)');
    expect(query.params).toEqual(['2026-12-02', rows[0]!.id]);
    const asc = keysetAfter({ ...keyset, direction: 'asc' }, encodeCursor('a', rows[0]!.id));
    expect(dialect.sqlToQuery(asc!).sql).toContain(') > (');
    expect(keysetAfter(keyset, undefined)).toBeUndefined();
    expect(keysetOrder(keyset).map((part) => dialect.sqlToQuery(part).sql)).toEqual([
      't.created_at DESC',
      't.id DESC',
    ]);
  });
});

describe('limits and search', () => {
  it('caps the limit on the server', () => {
    expect(clampLimit(10_000)).toBe(MAX_PAGE_LIMIT);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-5)).toBe(1);
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(Number.NaN, 25)).toBe(25);
    expect(clampLimit(20.9)).toBe(20);
  });

  it('rejects a limit over 100 in the procedure input', () => {
    const input = z.strictObject(pageFields(50));
    expect(input.parse({})).toEqual({ limit: 50 });
    expect(input.safeParse({ limit: 101 }).success).toBe(false);
    expect(input.parse({ search: '   ' }).search).toBeUndefined();
    expect(input.parse({ search: ' Ada ' }).search).toBe('Ada');
    expect(input.safeParse({ search: 'x'.repeat(101) }).success).toBe(false);
  });

  it('matches LIKE wildcards literally', () => {
    expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
});
