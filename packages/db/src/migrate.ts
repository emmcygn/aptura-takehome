import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles, type MigrationMeta } from 'drizzle-orm/migrator';
import type { ReservedSql } from 'postgres';
import type { Db } from './client.js';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

/**
 * Put this comment in a migration file that must not run inside a transaction
 * (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE ... ADD VALUE` before use, ...).
 * Its statements then run one by one, each committing on its own, so write
 * them to be safe to re-run (`IF NOT EXISTS`). The runner refuses to record
 * the file while any index in the database is invalid.
 */
export const NO_TRANSACTION_MARKER = '-- aptura:no-transaction';

/** DDL waits this long for a lock, then fails instead of stalling all traffic behind it. */
const LOCK_TIMEOUT = '5s';

/** Arbitrary constant: the advisory lock that serialises migration runs. */
const MIGRATION_LOCK_KEY = 7_233_100_117;

/** How often a waiting run asks for the advisory lock again. */
const LOCK_POLL_MS = 200;

/**
 * Journal timestamps of the first baseline (commit 6ca6500). It was replaced
 * by different files, so a database built from it cannot be migrated forward.
 */
const REPLACED_BASELINE_TIMESTAMPS: readonly number[] = [
  1_796_068_739_533, 1_796_069_093_672, 1_796_069_096_127,
];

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
 * - a file marked with {@link NO_TRANSACTION_MARKER} runs outside a
 *   transaction, and is not recorded while an index is invalid;
 * - `lock_timeout` and a known `search_path` are set for every file, so no
 *   migration depends on the session it runs in. Both are put back before the
 *   connection returns to the pool, also after a failure;
 * - a session advisory lock stops two deploys migrating at the same time;
 * - a migration is "applied" when its own timestamp is recorded, not when it
 *   is older than the newest applied one, so a migration merged late with an
 *   earlier timestamp still runs;
 * - an applied migration whose file changed since is an error, and so is a
 *   database built from the replaced first baseline.
 */
export async function runMigrations(db: Db, options: RunMigrationsOptions = {}): Promise<string[]> {
  const migrations = readMigrationFiles({
    migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER,
  });
  const connection = await db.$client.reserve();
  return runThenCleanUp(
    () =>
      withMigrationLock(connection, () =>
        withSettingsRestored(connection, () => applyPending(connection, migrations)),
      ),
    async () => connection.release(),
  );
}

/**
 * Ask for the lock again and again instead of waiting inside one statement. A
 * statement that waits keeps its snapshot, CREATE INDEX CONCURRENTLY waits for
 * every older snapshot, and so a deploy that is only queueing would deadlock
 * with the one in front of it and leave an invalid index behind.
 */
async function withMigrationLock<T>(connection: ReservedSql, work: () => Promise<T>): Promise<T> {
  for (;;) {
    const [row] = await connection<{ locked: boolean }[]>`
      SELECT pg_catalog.pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) AS locked
    `;
    if (row?.locked) break;
    await delay(LOCK_POLL_MS);
  }
  return runThenCleanUp(work, async () => {
    await connection`SELECT pg_catalog.pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
  });
}

/** Put `search_path` and `lock_timeout` back to exactly what they were. */
async function withSettingsRestored<T>(
  connection: ReservedSql,
  work: () => Promise<T>,
): Promise<T> {
  const [before] = await connection<{ path: string; timeout: string }[]>`
    SELECT pg_catalog.current_setting('search_path') AS path,
           pg_catalog.current_setting('lock_timeout') AS timeout
  `;
  if (!before) throw new Error('Postgres did not report its settings');
  return runThenCleanUp(work, async () => {
    // A no-transaction file can fail inside a BEGIN of its own. Outside a
    // transaction this is only a warning.
    await connection.unsafe('ROLLBACK');
    await connection`
      SELECT pg_catalog.set_config('search_path', ${before.path}, false),
             pg_catalog.set_config('lock_timeout', ${before.timeout}, false)
    `;
  });
}

/** Always cleans up, and reports the error of `work` over one from the clean-up. */
async function runThenCleanUp<T>(work: () => Promise<T>, cleanUp: () => Promise<void>): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    try {
      await cleanUp();
    } catch {
      // Preserve the original failure even if cleanup throws synchronously.
    }
    throw error;
  }
  await cleanUp();
  return result;
}

async function applyPending(
  connection: ReservedSql,
  migrations: MigrationMeta[],
): Promise<string[]> {
  await connection.unsafe('SET search_path = pg_catalog, pg_temp');
  const hashByTimestamp = await readApplied(connection);
  if (REPLACED_BASELINE_TIMESTAMPS.some((timestamp) => hashByTimestamp.has(timestamp))) {
    throw new Error(
      'This database was created with the first baseline (commit 6ca6500), which has been ' +
        'replaced, so it cannot be migrated forward. Nothing was changed. Reset it: ' +
        '`pnpm db:reset` deletes all its data, then migrates and seeds it. ' +
        'To keep the data, export it first or use a new database.',
    );
  }
  await createBookkeeping(connection);

  const applied: string[] = [];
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
    await applyMigration(connection, migration);
    applied.push(migration.hash);
  }
  return applied;
}

/** Hash by journal timestamp. Reads only: it runs before anything may change. */
async function readApplied(connection: ReservedSql): Promise<Map<number, string>> {
  const [table] = await connection<{ exists: boolean }[]>`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists
  `;
  if (!table?.exists) return new Map();
  const rows = await connection<{ hash: string; created_at: string }[]>`
    SELECT hash, created_at FROM drizzle.__drizzle_migrations
  `;
  return new Map(rows.map((row) => [Number(row.created_at), row.hash]));
}

async function createBookkeeping(connection: ReservedSql): Promise<void> {
  await connection.unsafe('CREATE SCHEMA IF NOT EXISTS drizzle');
  await connection.unsafe(`
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )
  `);
}

async function applyMigration(connection: ReservedSql, migration: MigrationMeta): Promise<void> {
  const statements = migration.sql.filter((statement) => statement.trim() !== '');
  const record = () => connection`
    INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
    VALUES (${migration.hash}, ${migration.folderMillis})
  `;
  // For every file: the one before it may have changed either setting, or
  // installed an extension.
  await setMigrationSettings(connection);

  if (migration.sql.some((statement) => statement.includes(NO_TRANSACTION_MARKER))) {
    try {
      for (const statement of statements) await connection.unsafe(statement);
    } catch (error) {
      try {
        await connection.unsafe('ROLLBACK');
      } catch {
        throw error;
      }
      await refuseInvalidIndexes(connection, migration, error);
      throw error;
    }
    // IF NOT EXISTS is satisfied by the invalid index of a failed build, so
    // "no error" does not mean the index works.
    await refuseInvalidIndexes(connection, migration);
    await record();
    return;
  }

  await connection.unsafe('BEGIN');
  try {
    for (const statement of statements) await connection.unsafe(statement);
    await record();
    await connection.unsafe('COMMIT');
  } catch (error) {
    try {
      await connection.unsafe('ROLLBACK');
    } catch {
      // Preserve the migration failure if the connection was lost.
    }
    throw error;
  }
}

/**
 * New objects go to `public`. The schemas of the extensions we use follow, so
 * their types, operators and operator classes resolve wherever an
 * administrator installed them. `pg_catalog` is searched first implicitly;
 * `pg_temp` is named last, or it would be searched before everything.
 * Migrations that use another extension must add it here.
 */
async function setMigrationSettings(connection: ReservedSql): Promise<void> {
  await connection.unsafe(`
    SELECT
      pg_catalog.set_config('lock_timeout', '${LOCK_TIMEOUT}', false),
      pg_catalog.set_config(
        'search_path',
        pg_catalog.concat_ws(
          ', ',
          'public',
          (
            SELECT pg_catalog.string_agg(DISTINCT pg_catalog.quote_ident(n.nspname), ', ')
            FROM pg_catalog.pg_extension e
            JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) e.extnamespace
            WHERE e.extname IN ('vector', 'citext', 'pg_trgm')
              AND n.nspname NOT IN ('public', 'pg_catalog')
          ),
          'pg_temp'
        ),
        false
      )
  `);
}

/**
 * Throw if any index outside the system schemas is invalid or not ready.
 * Looking at the whole database, rather than parsing index names out of the
 * migration, also finds what a failed `REINDEX CONCURRENTLY` leaves behind.
 * Partitioned parents (relkind `I`) are skipped: `CREATE INDEX ON ONLY` makes
 * them invalid on purpose until every partition is attached.
 */
async function refuseInvalidIndexes(
  connection: ReservedSql,
  migration: MigrationMeta,
  cause?: unknown,
): Promise<void> {
  const invalid = await connection<{ name: string }[]>`
    SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT (i.indisvalid AND i.indisready)
      AND c.relkind = 'i'
      AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    ORDER BY 1
  `;
  if (invalid.length === 0) return;
  throw new Error(
    [
      `Migration with timestamp ${migration.folderMillis} was not recorded as applied, because ` +
        'these indexes are invalid (a concurrent build failed or is still running):',
      ...invalid.map(({ name }) => `  - ${name}`),
      'Nothing was dropped. To recover:',
      '  1. If pg_stat_progress_create_index shows a build still running, let it finish and go to step 4.',
      '  2. Otherwise fix what made the build fail: duplicate rows for a unique index, or a long ' +
        `transaction that held a lock for more than ${LOCK_TIMEOUT}.`,
      '  3. Drop each invalid index (if one backs a constraint, run REINDEX INDEX CONCURRENTLY instead):',
      ...invalid.map(({ name }) => `       DROP INDEX CONCURRENTLY ${name};`),
      '  4. Run `pnpm db:migrate` again.',
    ].join('\n'),
    { cause },
  );
}
