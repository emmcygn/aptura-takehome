import { createHmac } from 'node:crypto';
import type { Env } from '@aptura/config';
import { rateLimits, type Db, type Tx } from '@aptura/db';
import { eq, sql } from 'drizzle-orm';
import { AppError } from './errors/app-error.js';

export interface RateLimit {
  /** Keeps limits apart, e.g. `auth.sign_in`. */
  name: string;
  /** At most 1000. */
  limit: number;
  windowSeconds: number;
}

type Deps = { db: Db | Tx; env: Pick<Env, 'SESSION_SECRET'> };

/** Keyed, because emails and IPs are easy to guess from a plain hash. */
function keyHash(deps: Deps, limit: RateLimit, subject: readonly string[]): string {
  return createHmac('sha256', deps.env.SESSION_SECRET)
    .update(JSON.stringify([limit.name, ...subject]))
    .digest('hex');
}

/**
 * Counts one attempt, or throws `TOO_MANY_REQUESTS` if `limit` attempts were
 * already allowed in the last `windowSeconds`. Blocked attempts are not counted.
 *
 * Checking and counting are one statement on one row, which Postgres locks, so
 * the limit holds across API processes and for requests that arrive together.
 */
export async function consumeRateLimit(
  deps: Deps,
  limit: RateLimit,
  subject: readonly string[],
): Promise<void> {
  const window = sql`make_interval(secs => ${limit.windowSeconds})`;
  // clock_timestamp(), not now(): this may have waited for another request.
  const recentHits = sql`FROM unnest(rate_limits.hits) AS hit WHERE hit > clock_timestamp() - ${window}`;
  const allowed = await deps.db.execute(sql`
    INSERT INTO rate_limits (key_hash, hits, expires_at)
    VALUES (
      ${keyHash(deps, limit, subject)},
      ARRAY[statement_timestamp()],
      statement_timestamp() + ${window}
    )
    ON CONFLICT (key_hash) DO UPDATE
    SET (hits, expires_at) = (
      WITH tick AS MATERIALIZED (SELECT clock_timestamp() AS hit_at)
      SELECT ARRAY(
        SELECT hit FROM unnest(rate_limits.hits) AS hit WHERE hit > tick.hit_at - ${window}
      ) || tick.hit_at, tick.hit_at + ${window}
      FROM tick
    )
    WHERE (SELECT count(*) ${recentHits}) < ${limit.limit}
    RETURNING key_hash
  `);
  if (allowed.length === 0) {
    throw new AppError({
      code: 'TOO_MANY_REQUESTS',
      reason: 'rate_limited',
      message: 'Too many attempts. Please wait a few minutes and try again.',
    });
  }
}

/** Forgets the attempts so far. */
export async function resetRateLimit(
  deps: Deps,
  limit: RateLimit,
  subject: readonly string[],
): Promise<void> {
  await deps.db.delete(rateLimits).where(eq(rateLimits.keyHash, keyHash(deps, limit, subject)));
}
