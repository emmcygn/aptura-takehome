import { sql, type SQL } from 'drizzle-orm';
import { customType, numeric, timestamp, uuid } from 'drizzle-orm/pg-core';
import { newId } from '../ids.js';

/** Case-insensitive text (the `citext` extension). */
export const citext = customType<{ data: string }>({
  dataType: () => 'citext',
});

/** Primary key: UUIDv7 made in the app. There is no database default on purpose. */
export const id = () => uuid('id').primaryKey().$defaultFn(newId);

export const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const createdAt = () => timestamptz('created_at').notNull().defaultNow();

/** Kept current by the `set_updated_at` trigger (see the triggers migration). */
export const updatedAt = () => timestamptz('updated_at').notNull().defaultNow();

/** A score from 0.00 to 100.00. Pair it with `scoreRange` in the table's checks. */
export const score = (name: string) => numeric(name, { precision: 5, scale: 2, mode: 'number' });

/*
 * CHECK-constraint fragments. They are built from constants in this codebase,
 * never from input, and are inlined because DDL cannot take bind parameters.
 */

/** `column IN ('a', 'b', ...)` */
export function inList(column: string, values: readonly string[]): SQL {
  return sql.raw(`"${column}" IN (${values.map((value) => `'${value}'`).join(', ')})`);
}

/** `column` is null or between 0 and 100. */
export function scoreRange(column: string): SQL {
  return sql.raw(`"${column}" IS NULL OR ("${column}" >= 0 AND "${column}" <= 100)`);
}

/** `column` is null or a three-letter upper-case ISO 4217 code. */
export function currencyCode(column: string): SQL {
  return sql.raw(`"${column}" IS NULL OR "${column}" ~ '^[A-Z]{3}$'`);
}

/** `column` is null or a two-letter upper-case ISO 3166-1 code. */
export function countryCode(column: string): SQL {
  return sql.raw(`"${column}" IS NULL OR "${column}" ~ '^[A-Z]{2}$'`);
}

/** `column` looks like `<entity>.<past_tense_verb>`, e.g. `application.submitted`. */
export function dottedTypeName(column: string): SQL {
  return sql.raw(`"${column}" ~ '^[a-z][a-z0-9_]*\\.[a-z][a-z0-9_]*$'`);
}

/** `column` is a lower-case identifier, e.g. `duplicate_email`. */
export function identifierName(column: string): SQL {
  return sql.raw(`"${column}" ~ '^[a-z][a-z0-9_]*$'`);
}

/** `column` is null or 64 lower-case hex characters. */
export function sha256Hex(column: string): SQL {
  return sql.raw(`"${column}" IS NULL OR "${column}" ~ '^[0-9a-f]{64}$'`);
}

/**
 * `column` holds tags in canonical form: lower-case, trimmed, not empty, no
 * duplicates (the `tags_are_normalized` function). GIN matching is exact, so a
 * stray `Python` would silently never match a search for `python`.
 */
export function normalizedTags(column: string): SQL {
  return sql.raw(`tags_are_normalized("${column}")`);
}

/** `column` is a JSON object, not an array or a scalar. */
export function jsonObject(column: string): SQL {
  return sql.raw(`jsonb_typeof("${column}") = 'object'`);
}

/** Step kinds that run an assessment; such a step must name one, others must not. */
export function assessmentIffAssessmentKind(): SQL {
  return sql.raw(`("kind" IN ('assessment', 'project_test')) = ("assessment_id" IS NOT NULL)`);
}
