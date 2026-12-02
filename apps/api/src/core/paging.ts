import { sql, type AnyColumn, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from './errors/app-error.js';

/*
 * Shared list paging for every table in both apps.
 *
 * - Keyset ("cursor") pages on `(sort key, id)`, so a page costs the same at row 50 and at row
 *   50,000, and rows added or removed between pages never cause a duplicate or a skip.
 * - The server caps `limit` at {@link MAX_PAGE_LIMIT}, whatever the caller sends.
 * - `search` is a plain substring, matched with ILIKE (backed by a trigram index where one
 *   exists). `%`, `_` and `\` in it match themselves.
 * - The total is counted only for the first page, and only up to {@link COUNT_CAP} rows, so the
 *   count can never cost more than reading that many index entries.
 */

/** No list returns more than this many rows per request. */
export const MAX_PAGE_LIMIT = 100;
/** Counting stops here; the UI then shows "10,000+". */
export const COUNT_CAP = 10_000;
/** Longest search text accepted. */
export const SEARCH_MAX = 100;

/** How the sort key is written back from the cursor. Must match the sort expression's type. */
export type SortCast = 'timestamptz' | 'text' | 'numeric' | 'uuid';

export interface Keyset {
  /** A non-null expression. Wrap nullable columns in `coalesce`. */
  sort: AnyColumn | SQL;
  cast: SortCast;
  /** The tie-breaker: unique per row. */
  id: AnyColumn | SQL;
  direction: 'asc' | 'desc';
}

/** The zod fields every paged list takes. Spread them into the procedure's input object. */
export function pageFields(defaultLimit: number) {
  return {
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).default(clampLimit(defaultLimit)),
    search: z
      .string()
      .trim()
      .max(SEARCH_MAX)
      .optional()
      .transform((value) => (value === '' ? undefined : value)),
  };
}

/** The server-side cap, for callers that skip zod (other modules, jobs, tests). */
export function clampLimit(limit: number | undefined, fallback = 50): number {
  const value = limit === undefined || !Number.isFinite(limit) ? fallback : Math.trunc(limit);
  return Math.min(Math.max(value, 1), MAX_PAGE_LIMIT);
}

/** `%text%` for ILIKE, with the LIKE wildcards in `text` escaped. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function encodeCursor(sortKey: string, id: string): string {
  return Buffer.from(JSON.stringify([sortKey, id]), 'utf8').toString('base64url');
}

const cursorSchema = z.tuple([z.string().max(200), z.string().min(1).max(100)]);

/** Reads a cursor this module wrote. A cursor from anywhere else is a 400, not a 500. */
export function decodeCursor(cursor: string): [sortKey: string, id: string] {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    // Bad encodings fail the same check as bad values.
  }
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'invalid_cursor',
      message: 'This list changed shape. Reload it to continue.',
    });
  }
  return parsed.data;
}

function typed(value: string, cast: SortCast): SQL {
  switch (cast) {
    case 'timestamptz':
      return sql`${value}::timestamptz`;
    case 'numeric':
      return sql`${value}::numeric`;
    case 'uuid':
      return sql`${value}::uuid`;
    case 'text':
      return sql`${value}::text`;
  }
}

/** The WHERE part that starts the page after `cursor`, or `undefined` on the first page. */
export function keysetAfter(keyset: Keyset, cursor: string | undefined): SQL | undefined {
  if (cursor === undefined) return undefined;
  const [sortKey, id] = decodeCursor(cursor);
  const op = keyset.direction === 'desc' ? sql.raw('<') : sql.raw('>');
  return sql`(${keyset.sort}, ${keyset.id}) ${op} (${typed(sortKey, keyset.cast)}, ${id}::uuid)`;
}

/** ORDER BY sort key then id, both in the keyset's direction. */
export function keysetOrder(keyset: Keyset): SQL[] {
  const dir = sql.raw(keyset.direction === 'desc' ? 'DESC' : 'ASC');
  return [sql`${keyset.sort} ${dir}`, sql`${keyset.id} ${dir}`];
}

/**
 * Select this as `pageKey` with the rows. It is the sort key as Postgres prints it, so a
 * timestamp keeps its microseconds (a JS `Date` would round them off and skip rows).
 */
export function keysetKey(keyset: Keyset): SQL<string> {
  return sql<string>`(${keyset.sort})::text`;
}

export interface Page<Item> {
  items: Item[];
  /** Pass back as `cursor` for the next page. `null` on the last page. */
  nextCursor: string | null;
}

/**
 * Cuts a `limit + 1` read down to one page. `key` reads the row's `pageKey` and id; the extra
 * row only proves there is a next page.
 */
export function toPage<Row, Item = Row>(
  rows: readonly Row[],
  limit: number,
  key: (row: Row) => readonly [sortKey: string, id: string],
  map?: (row: Row) => Item,
): Page<Item> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(...key(last)) : null;
  return {
    items: map ? page.map(map) : (page as unknown as Item[]),
    nextCursor,
  };
}

export interface Total {
  /** Rows that match, counted up to {@link COUNT_CAP}. */
  count: number;
  /** `false` when counting stopped at the cap, so the real number is higher. */
  exact: boolean;
}

interface Executor {
  execute: (query: SQL) => PromiseLike<unknown>;
}

/**
 * Counts the rows of `matching` (a `SELECT` of the same FROM and WHERE as the list, any
 * columns), stopping at {@link COUNT_CAP}.
 */
export async function cappedCount(db: Executor, matching: SQLWrapper): Promise<Total> {
  const result = (await db.execute(
    sql`SELECT count(*)::int AS n FROM (${matching.getSQL()} LIMIT ${COUNT_CAP + 1}) AS capped`,
  )) as Iterable<{ n: number }> | { rows: { n: number }[] };
  const rows = Symbol.iterator in result ? [...result] : result.rows;
  const n = Number(rows[0]?.n ?? 0);
  return { count: Math.min(n, COUNT_CAP), exact: n <= COUNT_CAP };
}
