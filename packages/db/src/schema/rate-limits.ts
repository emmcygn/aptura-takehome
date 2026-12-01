import { check, index, pgTable, text } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sha256Hex, timestamptz } from './columns.js';

/**
 * Sliding-window rate limits shared by every API process. One row per limited
 * thing, holding the times of its allowed attempts inside the window.
 */
export const rateLimits = pgTable(
  'rate_limits',
  {
    /**
     * HMAC-SHA256, keyed with SESSION_SECRET, of the limit's name and subject
     * (an email and IP, say). No personal data can be read back from it.
     */
    keyHash: text('key_hash').primaryKey(),
    hits: timestamptz('hits').array().notNull(),
    /** When the newest hit leaves the window; the row is useless after that. */
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [
    check('rate_limits_key_hash_check', sha256Hex('key_hash')),
    check('rate_limits_hits_check', sql`cardinality(hits) BETWEEN 1 AND 1000`),
    index('rate_limits_expires_at_idx').on(t.expiresAt),
  ],
);
