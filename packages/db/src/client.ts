import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

/** Drizzle database handle. Close it with `db.$client.end()`. */
export type Db = PostgresJsDatabase<typeof schema> & { $client: postgres.Sql };

/** The handle passed to the callback of `db.transaction(...)`. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface CreateDbOptions {
  /** Maximum pool size. Defaults to 10. */
  max?: number;
}

export function createDb(url: string, options: CreateDbOptions = {}): Db {
  const client = postgres(url, {
    max: options.max ?? 10,
    connection: { default_transaction_isolation: 'read committed' },
    // "already exists, skipping" notices from idempotent DDL are not errors.
    onnotice: () => {},
  });
  return drizzle(client, { schema });
}
