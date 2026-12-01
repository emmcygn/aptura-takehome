import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { MIGRATIONS_FOLDER, NO_TRANSACTION_MARKER, runMigrations } from './migrate.js';
import * as schema from './schema/index.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 3 });
});

afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

interface FakeMigration {
  when: number;
  tag: string;
  sql: string;
}

/** A migrations folder in the layout drizzle-kit writes. */
function writeFolder(migrations: FakeMigration[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'aptura-migrations-'));
  mkdirSync(join(folder, 'meta'));
  for (const migration of migrations) {
    writeFileSync(join(folder, `${migration.tag}.sql`), migration.sql);
  }
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: migrations.map((migration, idx) => ({
        idx,
        version: '7',
        when: migration.when,
        tag: migration.tag,
        breakpoints: true,
      })),
    }),
  );
  return folder;
}

const createTable: FakeMigration = {
  when: 4_000_000_000_100,
  tag: 'a_create',
  sql: 'CREATE TABLE migrate_probe (id integer PRIMARY KEY, label text);',
};
const concurrentIndex: FakeMigration = {
  when: 4_000_000_000_300,
  tag: 'c_index',
  sql: `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS migrate_probe_label_idx ON migrate_probe (label);`,
};

describe('runMigrations', () => {
  it('is a no-op on a database that is already up to date', async () => {
    expect(await runMigrations(db)).toEqual([]);
  });

  it('runs a file marked no-transaction outside a transaction, so CREATE INDEX CONCURRENTLY works', async () => {
    const folder = writeFolder([createTable, concurrentIndex]);

    const applied = await runMigrations(db, { migrationsFolder: folder });
    const again = await runMigrations(db, { migrationsFolder: folder });

    const [index] = await db.execute<{ valid: boolean }>(sql`
      SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'migrate_probe_label_idx'::regclass
    `);
    expect(applied).toHaveLength(2);
    expect(again).toEqual([]);
    expect(index?.valid).toBe(true);
  });

  it('applies a migration merged late with an earlier timestamp', async () => {
    const late: FakeMigration = {
      when: 4_000_000_000_200,
      tag: 'b_late',
      sql: 'ALTER TABLE migrate_probe ADD COLUMN merged_late boolean;',
    };
    const folder = writeFolder([createTable, late, concurrentIndex]);

    const applied = await runMigrations(db, { migrationsFolder: folder });

    const columns = await db.execute(sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'migrate_probe' AND column_name = 'merged_late'
    `);
    expect(applied).toHaveLength(1);
    expect(columns).toHaveLength(1);
  });

  it('rolls a failed file back completely and reports the error', async () => {
    const broken: FakeMigration = {
      when: 4_000_000_000_400,
      tag: 'd_broken',
      sql: 'ALTER TABLE migrate_probe ADD COLUMN half_done integer;\n--> statement-breakpoint\nSELECT 1 / 0;',
    };
    const folder = writeFolder([createTable, concurrentIndex, broken]);

    await expect(runMigrations(db, { migrationsFolder: folder })).rejects.toThrow(
      /division by zero/,
    );

    const columns = await db.execute(sql`
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'migrate_probe' AND column_name = 'half_done'
    `);
    expect(columns).toEqual([]);
  });

  it('refuses to continue when an applied migration file was edited', async () => {
    const edited = { ...createTable, sql: `${createTable.sql}\n-- edited later` };
    const folder = writeFolder([edited]);

    await expect(runMigrations(db, { migrationsFolder: folder })).rejects.toThrow(/changed after/);
  });

  it('lets several processes migrate at once without applying anything twice', async () => {
    const racy: FakeMigration = {
      when: 4_000_000_000_500,
      tag: 'e_racy',
      sql: 'CREATE TABLE migrate_race (id integer PRIMARY KEY);',
    };
    const folder = writeFolder([createTable, concurrentIndex, racy]);

    const runs = await Promise.all(
      [0, 1, 2].map(() => runMigrations(db, { migrationsFolder: folder })),
    );

    expect(runs.map((run) => run.length).sort()).toEqual([0, 0, 1]);
  });
});

describe('migrations folder', () => {
  it('is in step with the schema files: drizzle-kit generate would write nothing', async () => {
    const meta = join(MIGRATIONS_FOLDER, 'meta');
    const latest = readdirSync(meta)
      .filter((name) => name.endsWith('_snapshot.json'))
      .sort()
      .at(-1);
    if (!latest) throw new Error('no snapshot found');
    const previous = JSON.parse(readFileSync(join(meta, latest), 'utf8'));

    const statements = await generateMigration(previous, generateDrizzleJson(schema, previous.id));

    expect(statements).toEqual([]);
  });
});
