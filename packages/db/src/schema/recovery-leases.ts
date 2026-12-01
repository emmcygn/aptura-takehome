import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const recoveryLeases = pgTable(
  'recovery_leases',
  {
    name: text().primaryKey(),
    token: uuid().notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      'recovery_leases_name_check',
      sql`length(${table.name}) BETWEEN 3 AND 64 AND ${table.name} ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$'`,
    ),
  ],
);
