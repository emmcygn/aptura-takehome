import { QUALITY_TIER_ORDER, TIER_LABELS } from '@aptura/domain';
import { sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { termOptions } from '../../talent/term-options.js';
import { assertFresh, decryptCursor, encryptCursor } from './cursor.js';
import {
  checkTerms,
  findMatches,
  loadOptions,
  loadPeople,
  SEARCH_BATCH,
  type SearchInput,
  type SearchPage,
  type SearchRow,
} from './query.js';

type Deps = Pick<Context, 'db' | 'env' | 'deadline'>;

/**
 * Each request checks at most 5,000 people, and about 500 saved passes against
 * their original records. After that, ops can keep searching.
 */
const LIMITS = { batches: 10, passes: 500 };

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/**
 * One page of the whole pool, newest account first. Each page is read at its
 * own moment, so someone who changes between pages can be missed. Only shared
 * facts decide who matches, so nothing private can change a page or its cursor.
 */
export function runSearch(
  { db, env, deadline }: Deps,
  opsId: string,
  { cursor: value, ...input }: SearchInput & { cursor?: string | undefined },
  limits: Partial<typeof LIMITS> = {},
): Promise<SearchPage> {
  checkTerms(input);
  const cursor = value === undefined ? null : decryptCursor(env, value, input, opsId);
  return db.transaction(async (tx) => {
    const [clock] = await tx.execute<{ now: string }>(
      sql`SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`,
    );
    if (clock === undefined) throw new Error('The database clock is unavailable');
    const { now } = clock;
    if (cursor !== null) assertFresh(cursor, now);
    const next = (after: string) => encryptCursor(env, { after, issuedAt: now }, input, opsId);

    const rows: SearchRow[] = [];
    const { batches, passes: maxPasses } = { ...LIMITS, ...limits };
    const work = { wanted: input.limit + 1, checked: 0, maxPasses, deadline };
    let after = cursor?.after ?? null;
    for (let batch = 0; batch < batches; batch += 1) {
      checkRequestDeadline(deadline);
      const people = await loadPeople(tx, input, after);
      work.wanted = input.limit + 1 - rows.length;
      const found = await findMatches(tx, input, people, now, work);
      rows.push(...found.rows);
      // One extra match proves there's another page, so it's never empty.
      if (rows.length > input.limit) {
        const shown = rows.slice(0, input.limit);
        const last = shown.at(-1);
        if (last === undefined) throw new Error('A full page has no last person');
        return { rows: shown, nextCursor: next(last.expertId), partial: false };
      }
      if (found.stopped) {
        after = found.checkedTo ?? after;
        break;
      }
      if (people.length < SEARCH_BATCH) return { rows, nextCursor: null, partial: false };
      after = people.at(-1)?.expertId ?? after;
      if (batch === batches - 1) {
        checkRequestDeadline(deadline);
        const others = await loadPeople(tx, input, after, 1);
        if (others.length === 0) return { rows, nextCursor: null, partial: false };
      }
    }
    if (after === null) throw new Error('A search stopped before it started');
    return { rows, nextCursor: next(after), partial: true };
  }, snapshot);
}

/** Quality tiers ops can filter by, best first. */
const tierOptions = QUALITY_TIER_ORDER.map((value) => ({ value, label: TIER_LABELS[value] }));

export function readOptions({ db }: Pick<Deps, 'db'>) {
  return db.transaction(
    async (tx) => ({ ...termOptions, ...(await loadOptions(tx)), tiers: tierOptions }),
    snapshot,
  );
}
