import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { eraseCoreExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { NO_TRANSACTION_MARKER, runMigrations } from './migrate.js';
import { applications, contracts, expertProfiles, files, users } from './schema/index.js';
import { CA6DF7F_ROW_COUNTS, populateCa6df7f } from './testing/ca6df7f-fixture.js';
import {
  openTransaction,
  settledOrBlocked,
  untilBlocked,
  type OpenTransaction,
} from './testing/concurrency.js';
import {
  makeAssessment,
  makeContractTemplate,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
  type Rejection,
} from './testing/fixtures.js';
import { loadTestEnv } from './testing/index.js';
import {
  assertContentsPreserved,
  readTableContents,
  tableRowCounts,
} from './testing/migration-contents.js';
import {
  CA6DF7F_LAST_TAG,
  createScratchDatabase,
  migrationsUpTo,
  writeMigrationsFolder,
  type FakeMigration,
} from './testing/scratch.js';

/*
 * Findings 9 to 11 of the second review, and the upgrade from ca6df7f. Each
 * test gets an empty database of its own.
 */

const SERVER_URL = loadTestEnv().DATABASE_URL;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Migration test cleanup failed');
});

async function emptyDatabase(max = 1): Promise<Db> {
  const database = await createScratchDatabase(SERVER_URL);
  cleanups.push(() => database.drop());
  const db = createDb(database.url, { max });
  cleanups.push(() => db.$client.end());
  return db;
}

async function messageOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    const messages: string[] = [];
    for (let current = error; current instanceof Error; current = current.cause) {
      messages.push(current.message);
    }
    return messages.join('\n');
  }
  throw new Error('expected a rejection');
}

const probeTable: FakeMigration = {
  when: 4_000_000_000_100,
  tag: 'a_probe',
  sql: `CREATE TABLE probe (id integer PRIMARY KEY, label text);
--> statement-breakpoint
INSERT INTO probe VALUES (1, 'same'), (2, 'same');`,
};
const uniqueIndex: FakeMigration = {
  when: 4_000_000_000_200,
  tag: 'b_unique',
  sql: `${NO_TRANSACTION_MARKER}
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS probe_label_idx ON public.probe (label);`,
};

describe('a failed concurrent index build', () => {
  it('is never recorded as applied, and every retry says how to recover', async () => {
    const db = await emptyDatabase();
    const folder = writeMigrationsFolder([probeTable, uniqueIndex]);
    const run = () => runMigrations(db, { migrationsFolder: folder });
    const recorded = async () => {
      const rows = await db.execute(sql`
        SELECT 1 FROM drizzle.__drizzle_migrations WHERE created_at = ${uniqueIndex.when}
      `);
      return rows.length;
    };

    const first = await messageOf(run());
    const retry = await messageOf(run());
    const recordedBefore = await recorded();
    const left = await db.execute(sql`
      SELECT 1 FROM pg_index
      WHERE indexrelid = 'public.probe_label_idx'::regclass AND NOT indisvalid
    `);
    // Follow the instructions.
    await db.execute(sql`DROP INDEX CONCURRENTLY public.probe_label_idx`);
    await db.execute(sql`UPDATE public.probe SET label = id::text`);
    const recovered = await run();

    expect(first).toMatch(/could not create unique index/);
    for (const message of [first, retry]) {
      expect(message).toContain('DROP INDEX CONCURRENTLY public.probe_label_idx;');
      expect(message).toContain('pnpm db:migrate');
    }
    expect(recordedBefore).toBe(0);
    expect(left).toHaveLength(1);
    expect(recovered).toHaveLength(1);
    expect(await recorded()).toBe(1);
  });

  it('is not caused by a second deploy waiting for its turn', async () => {
    // A deploy that waits inside one long statement holds a snapshot, and
    // CREATE INDEX CONCURRENTLY waits for old snapshots: a deadlock.
    const db = await emptyDatabase(3);
    const gateKey = 7_233_100_999;
    const gate = await db.$client.reserve();
    try {
      await gate`SELECT pg_advisory_lock(${gateKey})`;
      const gated: FakeMigration = {
        when: 4_000_000_000_150,
        tag: 'a2_gate',
        sql: `SELECT pg_advisory_xact_lock(${gateKey});`,
      };
      const index: FakeMigration = {
        ...uniqueIndex,
        sql: uniqueIndex.sql.replace('UNIQUE ', ''),
      };
      const folder = writeMigrationsFolder([probeTable, gated, index]);
      /** Wait until some other backend's latest statement looks like `pattern`. */
      const untilRunning = async (pattern: string) => {
        for (const deadline = Date.now() + 10_000; Date.now() < deadline; await delay(5)) {
          const rows = await gate`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
              AND query LIKE ${pattern}
          `;
          if (rows.length > 0) return;
        }
        throw new Error(`no statement like ${pattern} ran`);
      };
      const firstDeploy = runMigrations(db, { migrationsFolder: folder });
      firstDeploy.catch(() => {});
      await untilRunning('%pg_advisory_xact_lock%');
      const secondDeploy = runMigrations(db, { migrationsFolder: folder });
      secondDeploy.catch(() => {});
      // Matches pg_advisory_lock($1) and pg_try_advisory_lock($1).
      await untilRunning('%advisory_lock($1)%');
      await gate`SELECT pg_advisory_unlock(${gateKey})`;

      const applied = await Promise.all([firstDeploy, secondDeploy]);

      expect(applied.map((run) => run.length).sort()).toEqual([0, 3]);
    } finally {
      await gate`SELECT pg_advisory_unlock_all()`;
      gate.release();
    }
  });
});

describe('a database created with the old baseline (6ca6500)', () => {
  it('is refused before anything changes, with the reset it needs', async () => {
    const db = await emptyDatabase();
    // What 6ca6500 left behind, reduced to what matters: its journal rows and
    // the function the new baseline collides with.
    await db.execute(sql`CREATE SCHEMA drizzle`);
    await db.execute(sql`
      CREATE TABLE drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint
      )
    `);
    await db.execute(sql`
      INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
      VALUES ('a', 1796068739533), ('b', 1796069093672), ('c', 1796069096127)
    `);
    await db.execute(sql`
      CREATE FUNCTION public.normalize_email(email text) RETURNS text
      LANGUAGE sql IMMUTABLE RETURN lower(email)
    `);

    const message = await messageOf(runMigrations(db));
    const [state] = await db.execute<{ extensions: number; tables: number; rows: number }>(sql`
      SELECT
        (SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql')::int AS extensions,
        (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')::int AS tables,
        (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS rows
    `);

    expect(message).toContain('6ca6500');
    expect(message).toContain('pnpm db:reset');
    expect({ ...state }).toEqual({ extensions: 0, tables: 0, rows: 3 });
  });
});

describe('search_path', () => {
  it('creates everything in public, whatever the session has in front of it', async () => {
    const db = await emptyDatabase();
    await db.execute(sql`CREATE SCHEMA sneaky`);
    await db.execute(sql`SET search_path = sneaky, public`);

    await runMigrations(db);

    const [state] = await db.execute<{ outside: number; path: string }>(sql`
      SELECT
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'sneaky')::int
        + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'sneaky')::int AS outside,
        current_setting('search_path') AS path
    `);
    expect({ ...state }).toEqual({ outside: 0, path: 'sneaky, public' });
  });

  it('works with the extensions in another schema with an awkward name', async () => {
    const db = await emptyDatabase();
    await db.execute(sql`CREATE SCHEMA "Ext Schema"`);
    for (const name of ['vector', 'citext', 'pg_trgm']) {
      await db.execute(sql`CREATE EXTENSION ${sql.identifier(name)} WITH SCHEMA "Ext Schema"`);
    }

    await runMigrations(db);

    const rows = await db.execute<{ indexname: string }>(sql`
      SELECT indexname::text FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN ('users_full_name_trgm_idx', 'expert_profiles_embedding_hnsw_idx')
    `);
    const [type] = await db.execute<{ schema: string }>(sql`
      SELECT n.nspname::text AS schema
      FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE a.attrelid = 'public.users'::regclass AND a.attname = 'email'
    `);
    const [session] = await db.execute<{ path: string }>(
      sql`SELECT current_setting('search_path') AS path`,
    );
    // With its default path the session does not see the extension schema, so
    // this also proves the functions and triggers do not depend on it.
    const expert = await makeUser(db, 'expert');
    await db
      .update(expertProfiles)
      .set({ skills: ['sql'], phone: '123' })
      .where(eq(expertProfiles.userId, expert.id));
    expect(rows).toHaveLength(2);
    expect(type?.schema).toBe('Ext Schema');
    expect(session?.path).toBe('"$user", public');
  });

  for (const [kind, marker] of [
    ['in a transaction', ''],
    ['outside a transaction', NO_TRANSACTION_MARKER],
  ] as const) {
    it(`restores the connection's settings after a migration fails ${kind}`, async () => {
      const db = await emptyDatabase();
      await db.execute(sql`CREATE SCHEMA mine`);
      await db.execute(sql`SET search_path = mine, public`);
      await db.execute(sql`SET lock_timeout = '1234ms'`);
      const broken: FakeMigration = {
        when: 4_000_000_000_100,
        tag: 'a_broken',
        sql: `${marker}
SET search_path = mine;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
${marker === '' ? '' : 'BEGIN;\n--> statement-breakpoint\n'}SELECT 1 / 0;`,
      };

      const message = await messageOf(
        runMigrations(db, { migrationsFolder: writeMigrationsFolder([broken]) }),
      );

      // Pool size 1: this is the connection the migration ran on.
      const [settings] = await db.execute<{ path: string; timeout: string; locks: number }>(sql`
        SELECT current_setting('search_path') AS path,
               current_setting('lock_timeout') AS timeout,
               (SELECT count(*) FROM pg_locks
                 WHERE locktype = 'advisory' AND pid = pg_backend_pid())::int AS locks
      `);
      expect(message).toMatch(/division by zero/);
      expect({ ...settings }).toEqual({ path: 'mine, public', timeout: '1234ms', locks: 0 });
    });
  }

  it('is reset for every migration, so one file cannot redirect the next', async () => {
    const db = await emptyDatabase();
    await db.execute(sql`CREATE SCHEMA elsewhere`);
    const folder = writeMigrationsFolder([
      { when: 4_000_000_000_100, tag: 'a', sql: 'SET search_path = elsewhere;' },
      { when: 4_000_000_000_200, tag: 'b', sql: 'CREATE TABLE landed (id integer);' },
    ]);

    await runMigrations(db, { migrationsFolder: folder });

    const [table] = await db.execute<{ schemaname: string }>(
      sql`SELECT schemaname::text FROM pg_tables WHERE tablename = 'landed'`,
    );
    expect(table?.schemaname).toBe('public');
  });

  it('is fixed on every function of ours, with pg_temp last', async () => {
    const db = await emptyDatabase();
    await runMigrations(db);

    const wrong = await db.execute<{ name: string; config: string[] | null }>(sql`
      SELECT p.proname::text AS name, p.proconfig AS config
      FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
        )
        AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
    `);

    expect(wrong).toEqual([]);
  });
});

// These scenarios stop before the CV migration adds checked_at.
const historicalFileColumns = {
  ...getTableColumns(files),
  checkedAt: sql<null>`NULL`,
};

async function insertHistoricalFile(db: Db, id: string, ownerId: string, kind: 'contract' | 'cv') {
  await db.execute(sql`INSERT INTO public.files
    (id, owner_user_id, kind, storage_key, content_type, size_bytes)
    VALUES (${id}, ${ownerId}, ${kind}, ${id}, 'application/pdf', 1)`);
}

const holdsMigration = '20261201022857_contract_pdf_holds';
const upgradeThroughHolds = (db: Db) =>
  runMigrations(db, { migrationsFolder: migrationsUpTo(holdsMigration) });

describe('upgrading a database from ca6df7f', () => {
  // The current Drizzle table emits columns added after this fixture's schema.
  async function insertLegacyAttempt(
    db: Db | Tx,
    attempt: {
      id: string;
      expertId: string;
      assessmentId: string;
      assessmentVersionId: string;
      attemptNumber: number;
      status: 'in_progress' | 'expired' | 'voided';
    },
  ): Promise<void> {
    await db.execute(sql`
      INSERT INTO public.assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, attempt_number, status)
      VALUES (${attempt.id}, ${attempt.expertId}, ${attempt.assessmentId},
              ${attempt.assessmentVersionId}, ${attempt.attemptNumber}, ${attempt.status})
    `);
  }
  const fileKeysMigration = '20261201010821_drop_replaced_file_keys';
  const upgradeFileKeys = (db: Db) =>
    runMigrations(db, { migrationsFolder: migrationsUpTo(fileKeysMigration) });

  async function seededAtCa6df7f(): Promise<Db> {
    const db = await emptyDatabase(2);
    await runMigrations(db, { migrationsFolder: migrationsUpTo(CA6DF7F_LAST_TAG) });
    await populateCa6df7f(db);
    return db;
  }

  async function populatedContents(db: Db) {
    const tables = await readTableContents(db);
    expect(tableRowCounts(tables)).toEqual(CA6DF7F_ROW_COUNTS);
    return tables;
  }

  it('keeps every seeded row exactly as it was, and validates the new keys', async () => {
    const db = await seededAtCa6df7f();
    const before = await populatedContents(db);

    const applied = await upgradeFileKeys(db);

    const keys = await db.execute<{ name: string; valid: boolean; definition: string }>(sql`
      SELECT conname::text AS name, convalidated AS valid, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conname IN (
        'contracts_signed_file_fk', 'expert_profiles_cv_file_fk',
        'contracts_signed_file_id_files_id_fk', 'expert_profiles_cv_file_id_files_id_fk'
      )
      ORDER BY conname
    `);
    expect(applied).toHaveLength(5);
    assertContentsPreserved(before, await readTableContents(db));

    expect(await upgradeThroughHolds(db)).toHaveLength(1);
    const seededContracts = before.get('contracts');
    if (!seededContracts) throw new Error('Missing historical contracts');
    seededContracts.columns.push('hold_released_at');
    for (const row of seededContracts.rows.values()) row.hold_released_at = null;
    assertContentsPreserved(before, await readTableContents(db));
    expect(await db.$count(contracts, sql`${contracts.holdReleasedAt} IS NOT NULL`)).toBe(0);
    expect(keys.map((key) => ({ ...key }))).toEqual([
      {
        name: 'contracts_signed_file_fk',
        valid: true,
        definition:
          'FOREIGN KEY (signed_file_id, expert_id) REFERENCES files(id, owner_user_id) ON DELETE RESTRICT',
      },
      {
        name: 'expert_profiles_cv_file_fk',
        valid: true,
        definition:
          'FOREIGN KEY (cv_file_id, user_id) REFERENCES files(id, owner_user_id) ON DELETE SET NULL (cv_file_id)',
      },
    ]);
  });

  it.each([
    // A column rewrite changes the message without touching updated_at.
    [
      'offers',
      'ALTER TABLE public.offers ALTER COLUMN message TYPE text USING NULL::text',
      'field message changed',
    ],
    // A DDL rewrite can change an event even with its append-only row trigger enabled.
    [
      'events',
      `ALTER TABLE public.events ALTER COLUMN payload TYPE jsonb
      USING CASE WHEN type = 'offer.sent' THEN '{}'::jsonb ELSE payload END`,
      'field payload changed',
    ],
    ['project_assignments', 'DELETE FROM public.project_assignments', 'is missing'],
  ])('detects a destructive earlier migration in %s', async (table, mutation, diagnostic) => {
    const db = await seededAtCa6df7f();
    const before = await populatedContents(db);
    const folder = migrationsUpTo(fileKeysMigration);
    const file = join(folder, '20261201010800_integrity_rules.sql');
    // Run the rewrite before this file creates the trigger that depends on offers.message.
    writeFileSync(file, `${mutation};\n--> statement-breakpoint\n${readFileSync(file, 'utf8')}`);

    expect(await runMigrations(db, { migrationsFolder: folder })).toHaveLength(5);

    const after = await readTableContents(db);
    const [key] = before.get(table)?.rows.keys() ?? [];
    if (!key) throw new Error(`Missing historical row in ${table}`);
    expect(() => assertContentsPreserved(before, after)).toThrow(
      new Error(`${table} row ${key} ${diagnostic}`),
    );
  });

  const ownershipViolations: {
    rule: string;
    column: string;
    diagnostic: string;
    create: (db: Db) => Promise<string>;
  }[] = [
    {
      rule: 'contracts.signed_file_id points at a file of another user',
      column: 'contracts.signed_file_id',
      diagnostic: 'example contract',
      create: async (db) => {
        const foreign = await fileOfAnOpsUser(db, 'contract');
        // Name only columns that exist at ca6df7f. The current schema has newer ones.
        const [contract] = await db
          .select({
            expertId: contracts.expertId,
            templateId: contracts.templateId,
            templateVersionId: contracts.templateVersionId,
          })
          .from(contracts)
          .where(sql`signed_file_id IS NOT NULL`);
        if (!contract) throw new Error('Missing historical signed contract');
        // At ca6df7f the freeze trigger stops this on a signed contract, so
        // insert an unsigned one.
        const id = newId();
        await db.execute(sql`
          INSERT INTO public.contracts
            (id, expert_id, template_id, template_version_id, signed_file_id)
          VALUES (${id}, ${contract.expertId}, ${contract.templateId},
                  ${contract.templateVersionId}, ${foreign})
        `);
        return id;
      },
    },
    {
      rule: 'expert_profiles.cv_file_id points at a file of another user',
      column: 'expert_profiles.cv_file_id',
      diagnostic: 'example profile',
      create: async (db) => {
        const foreign = await fileOfAnOpsUser(db, 'cv');
        const expert = await makeUser(db, 'expert');
        await db
          .update(expertProfiles)
          .set({ cvFileId: foreign })
          .where(eq(expertProfiles.userId, expert.id));
        return expert.id;
      },
    },
  ];

  async function fileOfAnOpsUser(db: Db, kind: 'contract' | 'cv'): Promise<string> {
    const ops = await makeUser(db, 'ops');
    const id = newId();
    await insertHistoricalFile(db, id, ops.id, kind);
    return id;
  }

  for (const { rule, column, diagnostic, create } of ownershipViolations) {
    it(`stops at the ownership check, preserves every row and names the row: ${rule}`, async () => {
      const db = await seededAtCa6df7f();
      const id = await create(db);
      const before = await readTableContents(db);
      const folder = migrationsUpTo('20261201010818_file_owner_keys');

      const failure = runMigrations(db, { migrationsFolder: folder });
      const [message, result] = await Promise.all([messageOf(failure), rejectionOf(failure)]);

      const [state] = await db.execute<{ applied: number; added: number; keys: number }>(sql`
        SELECT
          (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS applied,
          (SELECT count(*) FROM pg_trigger WHERE tgname = 'users_guard_erasure')::int AS added,
          (SELECT count(*) FROM pg_constraint WHERE conname IN
            ('files_id_owner_unique', 'contracts_signed_file_fk', 'expert_profiles_cv_file_fk'))::int AS keys
      `);
      expect(result).toEqual({ code: '23514', constraint: 'file_owner_keys_existing_rows' });
      expect(message).toContain(column);
      expect(message).toContain(`${diagnostic}: ${id}`);
      expect(message).not.toContain('SECRET');
      // Integrity rules and indexes commit before the ownership check runs.
      expect({ ...state }).toEqual({ applied: 5, added: 1, keys: 0 });
      assertContentsPreserved(before, await readTableContents(db));
    });
  }

  /** Ways a ca6df7f database can already break an integrity rule. */
  const violations: { rule: string; create: (db: Db) => Promise<string> }[] = [
    {
      rule: 'assessment_attempts over the attempt limit',
      create: async (db) => {
        const ops = await makeUser(db, 'ops');
        const expert = await makeUser(db, 'expert');
        const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: 1 });
        const ids = [newId(), newId()] as const;
        for (const [index, id] of ids.entries()) {
          await insertLegacyAttempt(db, {
            id,
            expertId: expert.id,
            assessmentId: assessment.id,
            assessmentVersionId: version.id,
            attemptNumber: index + 1,
            status: index === 0 ? 'expired' : 'voided',
          });
        }
        await db.execute(sql`
          UPDATE public.assessment_attempts SET status = 'expired' WHERE id = ${ids[1]}
        `);
        return ids[1];
      },
    },
    {
      rule: 'assessment_attempts on a draft version',
      create: async (db) => {
        const ops = await makeUser(db, 'ops');
        const expert = await makeUser(db, 'expert');
        const { assessment, version } = await makeAssessment(db, ops.id, { publish: false });
        const id = newId();
        // Stands in for the race: the trigger is off for this one insert.
        await db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await insertLegacyAttempt(tx, {
            id,
            expertId: expert.id,
            assessmentId: assessment.id,
            assessmentVersionId: version.id,
            attemptNumber: 1,
            status: 'in_progress',
          });
        });
        return id;
      },
    },
    {
      rule: 'erased experts with personal data in applications',
      create: async (db) => {
        const [application] = await db
          .select({ expertId: applications.expertId })
          .from(applications);
        const expertId = application?.expertId ?? '';
        await db.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, expertId));
        await db
          .update(applications)
          .set({ declineReason: 'SECRET reason' })
          .where(eq(applications.expertId, expertId));
        return expertId;
      },
    },
  ];

  for (const { rule, create } of violations) {
    it(`stops, changes nothing and names the row: ${rule}`, async () => {
      const db = await seededAtCa6df7f();
      const id = await create(db);
      const before = await readTableContents(db);

      const message = await messageOf(
        runMigrations(db, { migrationsFolder: migrationsUpTo('20261201010800_integrity_rules') }),
      );

      const [state] = await db.execute<{ applied: number; added: number }>(sql`
        SELECT
          (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS applied,
          (SELECT count(*) FROM pg_trigger WHERE tgname = 'users_guard_erasure')::int AS added
      `);
      expect(message).toContain(rule);
      expect(message).toContain(id);
      expect(message).not.toContain('SECRET');
      expect({ ...state }).toEqual({ applied: 3, added: 0 });
      assertContentsPreserved(before, await readTableContents(db));
    });
  }

  it('accepts attempts that a later version with a higher limit allowed', async () => {
    const db = await seededAtCa6df7f();
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: 1 });
    const laterVersion = newId();
    // Only columns that exist at ca6df7f; Drizzle would name the newer ones too.
    await db.execute(sql`
      INSERT INTO assessment_versions
        (id, assessment_id, version, content, pass_score, max_attempts, published_at, created_by)
      VALUES (${laterVersion}, ${assessment.id}, 2, '{}'::jsonb, 70, 3, now(), ${ops.id})
    `);
    for (const [index, versionId] of [version.id, laterVersion, laterVersion].entries()) {
      await insertLegacyAttempt(db, {
        id: newId(),
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: versionId,
        attemptNumber: index + 1,
        status: 'expired',
      });
    }

    expect(await upgradeThroughHolds(db)).toHaveLength(6);
  });
});

describe('file ownership upgrade', () => {
  const finishUpgrade = (db: Db) =>
    runMigrations(db, {
      migrationsFolder: migrationsUpTo('20261201010821_drop_replaced_file_keys'),
    });

  async function setup(buildIndexes: boolean | 'baseline' = true) {
    const database = await createScratchDatabase(SERVER_URL);
    cleanups.push(() => database.drop());
    const migrator = createDb(database.url, { max: 1 });
    const writers = createDb(database.url, { max: 5 });
    cleanups.push(
      () => migrator.$client.end(),
      () => writers.$client.end(),
    );
    await runMigrations(migrator, {
      migrationsFolder: migrationsUpTo(
        buildIndexes === 'baseline'
          ? CA6DF7F_LAST_TAG
          : buildIndexes
            ? '20261201010816_file_owner_indexes'
            : '20261201010800_integrity_rules',
      ),
    });
    const [backend] = await migrator.execute<{ pid: number }>(sql`
      SELECT pg_backend_pid() AS pid
    `);
    if (!backend) throw new Error('No migrator backend');
    const ops = await makeUser(writers, 'ops');
    const expert = await makeUser(writers, 'expert');
    const { template, version } = await makeContractTemplate(writers, ops.id);
    const [pdf, cv] = [newId(), newId()] as const;
    await insertHistoricalFile(writers, pdf, ops.id, 'contract');
    await insertHistoricalFile(writers, cv, ops.id, 'cv');
    const contract = {
      id: newId(),
      templateId: template.id,
      templateVersionId: version.id,
      expertId: expert.id,
      signedFileId: pdf,
      signedAt: new Date(),
      status: 'signed' as const,
    };
    const profile = eq(expertProfiles.userId, expert.id);
    // Drizzle runs a raw query again each time it is awaited. The async function
    // returns a normal promise, so this insert runs only once.
    const addPdf = async (tx: Pick<Db, 'execute'>) => {
      await tx.execute(sql`
      INSERT INTO public.contracts
        (id, template_id, template_version_id, expert_id, signed_file_id, signed_at, status)
      VALUES (${contract.id}, ${contract.templateId}, ${contract.templateVersionId},
              ${contract.expertId}, ${contract.signedFileId}, ${contract.signedAt.toISOString()}::timestamptz,
              ${contract.status})
    `);
    };
    const readPdf = async () => {
      const [row] = await writers
        // This fixture also runs before the hold column exists.
        .select({ ...getTableColumns(contracts), holdReleasedAt: sql<null>`NULL` })
        .from(contracts)
        .where(eq(contracts.id, contract.id));
      return row;
    };
    const addCv = (tx: Pick<Db, 'update'>) =>
      tx.update(expertProfiles).set({ cvFileId: cv }).where(profile).execute();
    const state = async () => {
      const [row] = await writers.execute<{ applied: number; keys: number; indexes: number }>(sql`
        SELECT (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS applied,
               (SELECT count(*) FROM pg_constraint WHERE conname IN
                 ('files_id_owner_unique', 'contracts_signed_file_fk', 'expert_profiles_cv_file_fk'))::int AS keys,
               (SELECT count(*) FROM pg_index i JOIN pg_class c ON i.indexrelid = c.oid
                WHERE i.indisvalid AND c.relname IN
                 ('files_id_owner_unique', 'contracts_signed_file_idx', 'expert_profiles_cv_file_idx'))::int AS indexes
      `);
      return { ...row };
    };
    return {
      migrator,
      writers,
      pid: backend.pid,
      contract,
      profile,
      pdf,
      cv,
      addPdf,
      readPdf,
      addCv,
      state,
    };
  }

  it('rejects both bad links written after indexes and allows metadata repair for an active signer', async () => {
    const { migrator, writers, contract, profile, pdf, addPdf, readPdf, addCv, state } =
      await setup();
    await addPdf(writers);
    await addCv(writers);
    const failure = finishUpgrade(migrator);
    const result = rejectionOf(failure);
    expect(await messageOf(failure)).toMatch(
      /contracts\.signed_file_id[\s\S]*expert_profiles\.cv_file_id/,
    );
    expect(await result).toEqual({ code: '23514', constraint: 'file_owner_keys_existing_rows' });
    expect(await state()).toEqual({ applied: 5, keys: 0, indexes: 3 });
    await writers.update(expertProfiles).set({ cvFileId: null }).where(profile);
    // The file was incorrectly attributed to ops, and this contract is its only reference.
    await writers.update(files).set({ ownerUserId: contract.expertId }).where(eq(files.id, pdf));
    expect(await finishUpgrade(migrator)).toHaveLength(3);
    expect(await state()).toEqual({ applied: 8, keys: 3, indexes: 3 });
    expect(await readPdf()).toMatchObject(contract);
  }, 30_000);

  it.each(['baseline', 'integrity'] as const)(
    'checks frozen ownership repair for an erased signer at %s',
    async (stage) => {
      const { migrator, writers, contract, pdf, addPdf, readPdf, state } = await setup('baseline');
      await addPdf(writers);
      await writers
        .update(users)
        .set({
          email: `erased-${contract.expertId}@erased.invalid`,
          fullName: 'Erased user',
          passwordHash: '!erased',
          status: 'deactivated',
          anonymizedAt: new Date(),
        })
        .where(eq(users.id, contract.expertId));
      const before = await readPdf();
      const [file] = await writers
        .select(historicalFileColumns)
        .from(files)
        .where(eq(files.id, pdf));
      if (!file) throw new Error('missing PDF fixture');
      const repair = () =>
        writers.execute<{ id: string }>(sql`
        UPDATE public.files AS f
        SET owner_user_id = ${contract.expertId}::uuid
        WHERE f.id = ${pdf}::uuid
          AND f.owner_user_id = ${file.ownerUserId}::uuid
          AND f.kind = 'contract' AND f.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM public.contracts AS c
            WHERE c.id = ${contract.id}::uuid AND c.signed_file_id = f.id
              AND c.expert_id = ${contract.expertId}::uuid AND c.signed_at IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.contracts AS c
            WHERE c.signed_file_id = f.id AND c.expert_id <> ${contract.expertId}::uuid
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.expert_profiles AS p
            WHERE p.cv_file_id = f.id AND p.user_id <> ${contract.expertId}::uuid
          )
        RETURNING f.id
      `);
      if (stage === 'baseline') {
        expect(await repair()).toEqual([{ id: pdf }]);
        expect(await finishUpgrade(migrator)).toHaveLength(5);
        expect(await state()).toEqual({ applied: 8, keys: 3, indexes: 3 });
      } else {
        await runMigrations(migrator, {
          migrationsFolder: migrationsUpTo('20261201010800_integrity_rules'),
        });
        expect(await rejectionOf(repair())).toEqual({
          code: '23001',
          constraint: 'expert_personal_data_erased',
        });
        expect(await rejectionOf(finishUpgrade(migrator))).toEqual({
          code: '23514',
          constraint: 'file_owner_keys_existing_rows',
        });
        expect(await state()).toEqual({ applied: 5, keys: 0, indexes: 3 });
      }
      const retained = await readPdf();
      const [finalFile] = await writers
        .select(historicalFileColumns)
        .from(files)
        .where(eq(files.id, pdf));
      expect(retained).toEqual(before);
      expect(finalFile).toEqual({
        ...file,
        ownerUserId: stage === 'baseline' ? contract.expertId : file.ownerUserId,
      });
    },
    30_000,
  );

  it('stops before freezing legacy tombstones with personal metadata', async () => {
    const { migrator, writers, pdf, state } = await setup('baseline');
    const where = eq(files.id, pdf);
    await writers
      .update(files)
      .set({ deletedAt: new Date(), originalFilename: 'Personal name.pdf' })
      .where(where);
    expect(await rejectionOrSuccess(finishUpgrade(migrator))).toEqual({
      code: '23514',
      constraint: 'files_deleted_metadata',
    });
    expect(await state()).toEqual({ applied: 3, keys: 0, indexes: 0 });
    await writers.update(files).set({ originalFilename: null, sha256: null }).where(where);
    expect(await finishUpgrade(migrator)).toHaveLength(5);
    const [file] = await writers.select(historicalFileColumns).from(files).where(where);
    expect(file).toMatchObject({
      deletedAt: expect.any(Date),
      originalFilename: null,
      sha256: null,
    });
  }, 30_000);

  it('preserves a premarked held PDF and refuses a purge acknowledgement after upgrade', async () => {
    const { migrator, writers, contract, pdf, addPdf } = await setup();
    const where = eq(files.id, pdf);
    await writers.update(files).set({ ownerUserId: contract.expertId }).where(where);
    await addPdf(writers);
    const deletedAt = new Date();
    await writers.update(files).set({ deletedAt }).where(where);
    await upgradeThroughHolds(migrator);

    const attempt = await rejectionOrSuccess(
      writers.update(files).set({ purgedAt: new Date() }).where(where).execute(),
    );
    const [file] = await writers.select(historicalFileColumns).from(files).where(where);
    expect(file).toMatchObject({ deletedAt, purgedAt: null });
    expect(attempt).toEqual({ code: '23001', constraint: 'files_signed_pdf_held' });
    const result = await writers.transaction((tx) =>
      eraseCoreExpertPersonalData(tx, contract.expertId, { actorUserId: null }),
    );
    expect(result.storageKeys).toEqual([]);
  }, 30_000);

  it('detects bad links committed while the concurrent index build waits', async () => {
    const { migrator, writers, pid, addPdf, addCv, state } = await setup(false);
    const gate = await openTransaction(writers);
    try {
      await gate.tx.execute(sql`LOCK TABLE files IN SHARE UPDATE EXCLUSIVE MODE`);
      const migration = rejectionOf(finishUpgrade(migrator));
      migration.catch(() => {});
      await untilBlocked(writers, pid, gate.pid);
      await addPdf(writers);
      await addCv(writers);
      await gate.commit();
      expect(await migration).toEqual({
        code: '23514',
        constraint: 'file_owner_keys_existing_rows',
      });
      expect(await state()).toEqual({ applied: 5, keys: 0, indexes: 3 });
    } finally {
      await gate.rollback();
    }
  }, 30_000);

  it('characterizes erasure preserving legacy cross-owner PDF and CV links in isolation', async () => {
    const { migrator, writers, contract, profile, pdf, cv, addPdf, addCv } = await setup();
    await upgradeThroughHolds(migrator);
    // Simulate illegal historical ownership with the two owner FKs removed in this scratch DB.
    await writers.execute(
      sql`ALTER TABLE public.contracts DROP CONSTRAINT contracts_signed_file_fk`,
    );
    await writers.execute(
      sql`ALTER TABLE public.expert_profiles DROP CONSTRAINT expert_profiles_cv_file_fk`,
    );
    const owner = await makeUser(writers, 'expert');
    await writers
      .update(files)
      .set({ ownerUserId: owner.id })
      .where(inArray(files.id, [pdf, cv]));
    await addPdf(writers);
    await addCv(writers);

    const result = await writers.transaction((tx) =>
      eraseCoreExpertPersonalData(tx, owner.id, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [],
      }),
    );

    expect(result.storageKeys).toEqual([]);
    const [held] = await writers.select().from(contracts).where(eq(contracts.id, contract.id));
    const [linked] = await writers.select().from(expertProfiles).where(profile);
    expect(held?.signedFileId).toBe(pdf);
    expect(linked?.cvFileId).toBe(cv);
    for (const id of [pdf, cv]) {
      const [file] = await writers
        .select(historicalFileColumns)
        .from(files)
        .where(eq(files.id, id));
      expect(file).toMatchObject({ deletedAt: null, purgedAt: null });
    }
  }, 30_000);

  it('characterizes lock timeout rollback and a clean migration retry', async () => {
    const { migrator, writers, pid, pdf, addPdf, addCv, state } = await setup();
    const gate = await openTransaction(writers);
    const pdfWriter = await openTransaction(writers);
    const cvWriter = await openTransaction(writers);
    try {
      await migrator.execute(sql`SET lock_timeout = '17s'`);
      await gate.tx.execute(sql`LOCK TABLE public.files IN ROW EXCLUSIVE MODE`);
      const migration = rejectionOf(finishUpgrade(migrator));
      migration.catch(() => {});
      await untilBlocked(writers, pid, gate.pid);
      const pdfWrite = addPdf(pdfWriter.tx);
      const cvWrite = addCv(cvWriter.tx);
      pdfWrite.catch(() => {});
      cvWrite.catch(() => {});
      await Promise.all([
        untilBlocked(writers, pdfWriter.pid, pid),
        untilBlocked(writers, cvWriter.pid, pid),
      ]);
      expect(await migration).toEqual({ code: '55P03', constraint: null });
      await Promise.all([pdfWrite, cvWrite]);
      await pdfWriter.rollback();
      await cvWriter.rollback();
      expect(await state()).toEqual({ applied: 5, keys: 0, indexes: 3 });
      const [settings] = await migrator.execute<{ timeout: string }>(sql`
        SELECT current_setting('lock_timeout') AS timeout
      `);
      expect(settings?.timeout).toBe('17s');
      // The earlier committed steps still permit legitimate file writes.
      await gate.tx.update(files).set({ originalFilename: 'test.pdf' }).where(eq(files.id, pdf));
      await gate.commit();
      expect(await finishUpgrade(migrator)).toHaveLength(3);
      expect(await state()).toEqual({ applied: 8, keys: 3, indexes: 3 });
    } finally {
      await gate.rollback();
      await pdfWriter.rollback();
      await cvWriter.rollback();
    }
  }, 30_000);

  it('blocks PDF, CV and file writers between the scan and the new keys', async () => {
    const { migrator, writers, pid, pdf, addPdf, addCv, state } = await setup();
    // The event trigger stops the real migration at its first ALTER TABLE.
    await writers.execute(sql`
      CREATE FUNCTION public.pause_file_owner_ddl() RETURNS event_trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF current_query() LIKE '%ADD CONSTRAINT "files_id_owner_unique"%' THEN
          PERFORM pg_advisory_xact_lock(82018);
        END IF;
      END
      $$
    `);
    await writers.execute(sql`
      CREATE EVENT TRIGGER pause_file_owner_ddl ON ddl_command_start
      WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.pause_file_owner_ddl()
    `);
    const gate = await openTransaction(writers);
    const pdfWriter = await openTransaction(writers);
    const cvWriter = await openTransaction(writers);
    const fileWriter = await openTransaction(writers);
    try {
      await gate.tx.execute(sql`SELECT pg_advisory_xact_lock(82018)`);
      // Stop before validation, which is allowed to contend with normal writes.
      const migration = runMigrations(migrator, {
        migrationsFolder: migrationsUpTo('20261201010818_file_owner_keys'),
      });
      migration.catch(() => {});
      await untilBlocked(writers, pid, gate.pid);
      const pdfWrite = rejectionOrSuccess(addPdf(pdfWriter.tx));
      const cvWrite = rejectionOrSuccess(addCv(cvWriter.tx));
      const fileWrite = fileWriter.tx
        .update(files)
        .set({ originalFilename: 'test.pdf' })
        .where(eq(files.id, pdf))
        .execute();
      const fileOutcome = rejectionOrSuccess(fileWrite);
      const advance = async (
        writer: OpenTransaction,
        outcome: Promise<Rejection | 'succeeded'>,
      ) => {
        const progress = await settledOrBlocked(outcome, writers, writer.pid, pid);
        if (progress === 'settled') {
          if ((await outcome) === 'succeeded') await writer.commit();
          else await writer.rollback();
        }
        return progress;
      };
      const [pdfProgress, cvProgress, fileProgress] = await Promise.all([
        advance(pdfWriter, pdfWrite),
        advance(cvWriter, cvWrite),
        advance(fileWriter, fileOutcome),
      ]);
      // End each transaction as soon as its write settles. The writers lock the same
      // file row, so one left open would hold up the others.
      const finish = async (
        writer: OpenTransaction,
        outcome: Promise<Rejection | 'succeeded'>,
        progress: Awaited<ReturnType<typeof advance>>,
      ) => {
        const result = await outcome;
        if (progress === 'blocked') {
          if (result === 'succeeded') await writer.commit();
          else await writer.rollback();
        }
        return result;
      };
      await gate.commit();
      const outcomes = await Promise.all([
        finish(pdfWriter, pdfWrite, pdfProgress),
        finish(cvWriter, cvWrite, cvProgress),
        finish(fileWriter, fileOutcome, fileProgress),
      ]);
      await pdfWriter.rollback();
      await cvWriter.rollback();
      await fileWriter.rollback();
      expect(outcomes).toEqual([
        { code: '23503', constraint: 'contracts_signed_file_fk' },
        { code: '23503', constraint: 'expert_profiles_cv_file_fk' },
        'succeeded',
      ]);
      expect(await migration).toHaveLength(1);
      expect(await state()).toEqual({ applied: 6, keys: 3, indexes: 3 });
      expect(await finishUpgrade(migrator)).toHaveLength(2);
    } finally {
      await gate.rollback();
      await fileWriter.rollback();
      await pdfWriter.rollback();
      await cvWriter.rollback();
    }
  }, 30_000);
});
