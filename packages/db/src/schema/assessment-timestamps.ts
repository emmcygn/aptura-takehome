import { sql } from 'drizzle-orm';
import { check } from 'drizzle-orm/pg-core';

/** Keep exact timestamps in the finite four-digit UTC year range. */
export function assessmentTimestampRange(table: string, column: string) {
  const value = sql.identifier(column);
  return check(
    `${table}_${column}_range`,
    sql`isfinite(${value}) AND ${value} >= timestamptz '0001-01-01 00:00:00+00'
      AND ${value} < timestamptz '10000-01-01 00:00:00+00'`,
  );
}
