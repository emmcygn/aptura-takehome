import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { Db } from './client.js';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

/**
 * Put this comment in a migration file that must not run inside a transaction
 * (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE ... ADD VALUE` before use, ...).
 * Its statements then run one by one, each committing on its own, so write
 * them to be safe to re-run (`IF NOT EXISTS`).
 */
export const NO_TRANSACTION_MARKER = '-- aptura:no-transaction';

/** DDL waits this long for a lock, then fails instead of stalling all traffic behind it. */
const LOCK_TIMEOUT = '5s';

/** Arbitrary constant: the advisory lock that serialises migration runs. */
const MIGRATION_LOCK_KEY = 7_233_100_117;

export interface RunMigrationsOptions {
  /** Defaults to this package's `migrations` folder. */
  migrationsFolder?: string;
}

/**
 * Apply every migration that has not run yet. Safe to call repeatedly and from
 * several processes at once.
 *
 * Reads the same folder and writes the same bookkeeping table
 * (`drizzle.__drizzle_migrations`) as Drizzle's migrator, but differs where
 * that one is unsafe on a live database with several teams shipping migrations:
 *
 * - one transaction **per file**, not one for the whole run;
 * - a file marked with {@link NO_TRANSACTION_MARKER} runs outside a transaction;
 * - `lock_timeout` is set for every file, so no migration can forget it;
 * - a session advisory lock stops two deploys migrating at the same time;
 * - a migration is "applied" when its own timestamp is recorded, not when it
 *   is older than the newest applied one, so a migration merged late with an
 *   earlier timestamp still runs;
 * - an applied migration whose file changed since is an error.
 */
export async function runMigrations(db: Db, options: RunMigrationsOptions = {}): Promise<string[]> {
  const migrations = readMigrationFiles({
    migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER,
  });
  const applied: string[] = [];
  const connection = await db.$client.reserve();
  let failure: { error: unknown } | undefined;
  try {
    await connection`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
    await connection.unsafe(`SET lock_timeout = '${LOCK_TIMEOUT}'`);
    await connection.unsafe('CREATE SCHEMA IF NOT EXISTS drizzle');
    await connection.unsafe(`
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    const rows = await connection<{ hash: string; created_at: string }[]>`
      SELECT hash, created_at FROM drizzle.__drizzle_migrations
    `;
    const hashByTimestamp = new Map(rows.map((row) => [Number(row.created_at), row.hash]));

    for (const migration of migrations) {
      const recordedHash = hashByTimestamp.get(migration.folderMillis);
      if (recordedHash !== undefined) {
        if (recordedHash !== migration.hash) {
          throw new Error(
            `Migration with timestamp ${migration.folderMillis} was changed after it was applied. ` +
              'Applied migrations are immutable: add a new one instead.',
          );
        }
        continue;
      }

      const statements = migration.sql.filter((statement) => statement.trim() !== '');
      const record = () => connection`
        INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${migration.hash}, ${migration.folderMillis})
      `;
      if (migration.sql.some((statement) => statement.includes(NO_TRANSACTION_MARKER))) {
        for (const statement of statements) await connection.unsafe(statement);
        await record();
      } else {
        await connection.unsafe('BEGIN');
        try {
          for (const statement of statements) await connection.unsafe(statement);
          await record();
          await connection.unsafe('COMMIT');
        } catch (error) {
          try {
            await connection.unsafe('ROLLBACK');
          } catch {
            // Preserve the migration error if the connection was already lost.
          }
          throw error;
        }
      }
      applied.push(migration.hash);
    }
  } catch (error) {
    failure = { error };
  }

  for (const close of [
    () => connection.unsafe('RESET lock_timeout'),
    () => connection`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`,
    () => connection.release(),
  ]) {
    try {
      await close();
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure !== undefined) throw failure.error;
  return applied;
}
