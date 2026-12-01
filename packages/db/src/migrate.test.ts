import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseCoreExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { MIGRATIONS_FOLDER, NO_TRANSACTION_MARKER, runMigrations } from './migrate.js';
import * as schema from './schema/index.js';
import { CA6DF7F_ROW_COUNTS, populateCa6df7f } from './testing/ca6df7f-fixture.js';
import { makeUser } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';
import {
  assertContentsPreserved,
  readTableContents,
  tableRowCounts,
} from './testing/migration-contents.js';
import { createScratchDatabase, migrationsUpTo } from './testing/scratch.js';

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
  let database: TestDatabase;
  let db: Db;

  beforeAll(async () => {
    database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    db = createDb(database.url, { max: 3 });
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.drop();
  });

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

describe('upgrading listing and offer pay', () => {
  const payMigration = '20261201024636_pay_units';

  // Compare application table DDL independently of data and migration bookkeeping.
  async function tableSchema(db: Db) {
    return db.execute(sql`
      WITH tables AS (
        SELECT c.oid AS id
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
      )
      SELECT 'column' AS kind, c.table_name::text AS table_name, c.column_name::text AS name,
             jsonb_build_array(c.ordinal_position, c.udt_name, c.is_nullable,
                               c.character_maximum_length, c.column_default, c.generation_expression) AS definition
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
      UNION ALL
      SELECT 'constraint', conrelid::regclass::text, conname::text,
             jsonb_build_array(pg_get_constraintdef(oid), convalidated)
      FROM pg_constraint WHERE conrelid IN (SELECT id FROM tables)
      UNION ALL
      SELECT 'index', indrelid::regclass::text, indexrelid::regclass::text,
             jsonb_build_array(pg_get_indexdef(indexrelid), indisvalid)
      FROM pg_index WHERE indrelid IN (SELECT id FROM tables)
      UNION ALL
      SELECT 'trigger', tgrelid::regclass::text, tgname::text,
             jsonb_build_array(pg_get_triggerdef(oid), tgenabled)
      FROM pg_trigger WHERE tgrelid IN (SELECT id FROM tables) AND NOT tgisinternal
      ORDER BY 1, 2, 3
    `);
  }

  it.each([
    { name: 'preserves existing rows and matches the fresh pay schema', corruptEvent: false },
    { name: 'detects an invented unit in a historical offer.sent event', corruptEvent: true },
  ])('$name', async ({ corruptEvent }) => {
    const scratch = await createScratchDatabase(loadTestEnv().DATABASE_URL);
    const upgraded = createDb(scratch.url, { max: 1 });
    const freshScratch = await createScratchDatabase(loadTestEnv().DATABASE_URL);
    const fresh = createDb(freshScratch.url, { max: 1 });
    try {
      const applied = await runMigrations(upgraded, {
        migrationsFolder: migrationsUpTo(payMigration, { inclusive: false }),
      });
      expect(applied).toHaveLength(9);
      await populateCa6df7f(upgraded);
      const ops = await makeUser(upgraded, 'ops');
      const expert = await makeUser(upgraded, 'expert');
      const bounds = [
        [5000, 8000, 'USD'],
        [4000, null, 'GBP'],
        [null, 9000, 'EUR'],
        [null, null, null],
      ] as const;
      const oldUnits = ['hour', 'day', 'fixed'] as const;
      for (const [index, [min, max, currency]] of bounds.entries()) {
        const jobId = newId();
        await upgraded.execute(sql`
          INSERT INTO public.jobs
            (id, title, description, created_by, rate_min_minor, rate_max_minor, rate_currency, updated_at)
          VALUES (${jobId}, 'Existing listing', 'Existing listing', ${ops.id},
                  ${min}, ${max}, ${currency}, '2026-01-01 12:00:00.123456+00')
        `);
        const unit = oldUnits[index];
        if (unit === undefined) continue;
        const applicationId = newId();
        await upgraded.execute(sql`
          INSERT INTO public.applications (id, expert_id, job_id)
          VALUES (${applicationId}, ${expert.id}, ${jobId})
        `);
        await upgraded.execute(sql`
          INSERT INTO public.offers
            (id, application_id, rate_minor, currency, rate_unit, created_by, updated_at)
          VALUES (${newId()}, ${applicationId}, ${1000 + index}, ${currency}, ${unit},
                  ${ops.id}, '2026-01-02 12:00:00.654321+00')
        `);
      }

      // Keep the historical signature held and add a separate, already released contract.
      const releasedSigner = await makeUser(upgraded, 'expert');
      const releasedContractId = newId();
      await upgraded.execute(sql`
        INSERT INTO public.contracts (id, expert_id, template_id, template_version_id, status, signed_at)
        SELECT ${releasedContractId}, ${releasedSigner.id}, template_id, template_version_id,
               'signed', signed_at
        FROM public.contracts
      `);
      await upgraded.transaction((tx) =>
        eraseCoreExpertPersonalData(tx, releasedSigner.id, {
          actorUserId: null,
          keepSignedContracts: false,
          approvedSignedContractIds: [releasedContractId],
        }),
      );

      const expected = await readTableContents(upgraded);
      expect(tableRowCounts(expected)).toMatchObject({
        ...CA6DF7F_ROW_COUNTS,
        users: 6,
        expert_profiles: 4,
        applications: 4,
        contracts: 2,
        events: 2,
        jobs: 5,
        offers: 4,
      });
      const releaseTimes = [...(expected.get('contracts')?.rows.values() ?? [])].map(
        (row) => row.hold_released_at,
      );
      expect(releaseTimes).toEqual(expect.arrayContaining([null, expect.any(String)]));
      const jobs = expected.get('jobs');
      if (!jobs) throw new Error('Missing historical jobs');
      expect(jobs.columns).not.toContain('rate_unit');
      jobs.columns.push('rate_unit');
      for (const job of jobs.rows.values()) {
        job.rate_unit = job.rate_min_minor !== null || job.rate_max_minor !== null ? 'hour' : null;
      }

      const folder = migrationsUpTo(payMigration);
      if (corruptEvent) {
        // Column rewrites can change append-only events without firing row triggers.
        appendFileSync(
          join(folder, `${payMigration}.sql`),
          `
--> statement-breakpoint
ALTER TABLE public.events ALTER COLUMN payload TYPE jsonb
USING CASE WHEN type = 'offer.sent' THEN payload || '{"rateUnit":"task"}'::jsonb ELSE payload END;
`,
        );
      }
      expect(await runMigrations(upgraded, { migrationsFolder: folder })).toHaveLength(1);

      const after = await readTableContents(upgraded);
      if (corruptEvent) {
        const event = [...(expected.get('events')?.rows ?? [])].find(
          ([, row]) => row.type === 'offer.sent',
        );
        const key = event?.[0];
        if (!key) throw new Error('Missing historical offer event');
        expect(() => assertContentsPreserved(expected, after)).toThrow(
          new Error(`events row ${key} field payload changed`),
        );
        return;
      }
      assertContentsPreserved(expected, after);
      await runMigrations(fresh, { migrationsFolder: migrationsUpTo(payMigration) });
      const freshSchema = await tableSchema(fresh);
      expect(await tableSchema(upgraded)).toEqual(freshSchema);
      expect(freshSchema).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'column', table_name: 'jobs', name: 'rate_unit' }),
          ...['jobs_rate_unit_check', 'jobs_rate_unit_pair_check', 'offers_rate_unit_check'].map(
            (name) =>
              expect.objectContaining({
                kind: 'constraint',
                name,
                definition: [expect.any(String), true],
              }),
          ),
          expect.objectContaining({
            kind: 'trigger',
            name: 'jobs_set_updated_at',
            definition: [expect.any(String), 'O'],
          }),
        ]),
      );
    } finally {
      await Promise.all([fresh.$client.end(), upgraded.$client.end()]);
      await Promise.all([scratch.drop(), freshScratch.drop()]);
    }
  });
});

describe('migrations folder', () => {
  it('ships results, CV attachments, fake operations and recovery leases in that order', () => {
    const meta = join(MIGRATIONS_FOLDER, 'meta');
    const journal = JSON.parse(readFileSync(join(meta, '_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const required = ['assessment_results', 'cv_attachments', 'fake_operations', 'recovery_leases'];
    const relevant = journal.entries.filter(({ tag }) =>
      required.includes(tag.replace(/^\d{14}_/, '')),
    );
    expect(relevant.map(({ tag }) => tag.replace(/^\d{14}_/, ''))).toEqual(required);
    expect(journal.entries.map(({ idx }) => idx)).toEqual(journal.entries.map((_, idx) => idx));
    expect(journal.entries.map(({ tag }) => `${tag}.sql`).sort()).toEqual(
      readdirSync(MIGRATIONS_FOLDER)
        .filter((name) => name.endsWith('.sql'))
        .sort(),
    );
    for (const { tag } of relevant) {
      expect(readdirSync(meta)).toContain(`${tag.split('_')[0]}_snapshot.json`);
    }
  });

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
