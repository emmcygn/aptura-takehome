import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import { NO_TRANSACTION_MARKER, runMigrations } from './migrate.js';
import {
  applications,
  assessmentAttempts,
  assessmentVersions,
  contracts,
  expertProfiles,
  files,
  users,
} from './schema/index.js';
import { populateCa6df7f } from './testing/ca6df7f-fixture.js';
import { makeAssessment, makeUser } from './testing/fixtures.js';
import { loadTestEnv } from './testing/index.js';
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
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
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

describe('upgrading a database from ca6df7f', () => {
  const fileKeysMigration = '20261201010821_drop_replaced_file_keys';
  const upgradeFileKeys = (db: Db) =>
    runMigrations(db, { migrationsFolder: migrationsUpTo(fileKeysMigration) });

  async function seededAtCa6df7f(): Promise<Db> {
    const db = await emptyDatabase(2);
    await runMigrations(db, { migrationsFolder: migrationsUpTo(CA6DF7F_LAST_TAG) });
    await populateCa6df7f(db);
    return db;
  }

  const rowCounts = {
    application_steps: 1,
    applications: 1,
    assessment_attempts: 1,
    assessment_versions: 1,
    assessments: 1,
    contract_template_versions: 1,
    contract_templates: 1,
    contracts: 1,
    events: 1,
    expert_profiles: 2,
    expert_step_results: 1,
    files: 2,
    identity_verifications: 1,
    integrity_signals: 1,
    job_steps: 1,
    jobs: 1,
    notes: 1,
    notifications: 1,
    offers: 1,
    project_assignments: 1,
    projects: 1,
    sessions: 0,
    users: 3,
  };

  /** Compare whole rows as text to retain exact timestamp and numeric precision. */
  async function contents(db: Db): Promise<Record<string, string[]>> {
    const tables = await db.execute<{ name: string }>(
      sql`SELECT tablename::text AS name FROM pg_tables WHERE schemaname = 'public'`,
    );
    const result: Record<string, string[]> = {};
    for (const { name } of tables) {
      const rows = await db.execute<{ row: string }>(sql`
        SELECT to_jsonb(t)::text AS row
        FROM public.${sql.identifier(name)} AS t
        ORDER BY to_jsonb(t)::text COLLATE "C"
      `);
      result[name] = rows.map(({ row }) => row);
    }
    return result;
  }

  async function populatedContents(db: Db) {
    const tables = await contents(db);
    expect(
      Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.length])),
    ).toEqual(rowCounts);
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
    expect(await contents(db)).toEqual(before);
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
    ['offers', 'UPDATE public.offers SET message = NULL'],
    // A DDL rewrite can change an event even with its append-only row trigger enabled.
    [
      'events',
      `ALTER TABLE public.events ALTER COLUMN payload TYPE jsonb
      USING CASE WHEN type = 'offer.sent' THEN '{}'::jsonb ELSE payload END`,
    ],
    ['project_assignments', 'DELETE FROM public.project_assignments'],
  ])('detects a destructive earlier migration in %s', async (table, mutation) => {
    const db = await seededAtCa6df7f();
    const before = await populatedContents(db);
    const folder = migrationsUpTo(fileKeysMigration);
    appendFileSync(
      join(folder, '20261201010800_integrity_rules.sql'),
      `\n--> statement-breakpoint\n${mutation};\n`,
    );

    expect(await runMigrations(db, { migrationsFolder: folder })).toHaveLength(5);

    const after = await contents(db);
    expect(after[table]).not.toEqual(before[table]);
  });

  /** Ways a ca6df7f database can already break a rule the upgrade adds. */
  const violations: { rule: string; create: (db: Db) => Promise<string> }[] = [
    {
      rule: 'contracts.signed_file_id points at a file of another user',
      create: async (db) => {
        const foreign = await fileOfAnOpsUser(db);
        const [contract] = await db
          .select()
          .from(contracts)
          .where(sql`signed_file_id IS NOT NULL`);
        // At ca6df7f the freeze trigger stops this on a signed contract, so
        // insert an unsigned one.
        const id = newId();
        await db.insert(contracts).values({
          id,
          expertId: contract?.expertId ?? '',
          templateId: contract?.templateId ?? '',
          templateVersionId: contract?.templateVersionId ?? '',
          signedFileId: foreign,
        });
        return id;
      },
    },
    {
      rule: 'expert_profiles.cv_file_id points at a file of another user',
      create: async (db) => {
        const foreign = await fileOfAnOpsUser(db);
        const expert = await makeUser(db, 'expert');
        await db
          .update(expertProfiles)
          .set({ cvFileId: foreign })
          .where(eq(expertProfiles.userId, expert.id));
        return expert.id;
      },
    },
    {
      rule: 'assessment_attempts over the attempt limit',
      create: async (db) => {
        const ops = await makeUser(db, 'ops');
        const expert = await makeUser(db, 'expert');
        const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: 1 });
        const ids = [newId(), newId()] as const;
        for (const [index, id] of ids.entries()) {
          await db.insert(assessmentAttempts).values({
            id,
            expertId: expert.id,
            assessmentId: assessment.id,
            assessmentVersionId: version.id,
            attemptNumber: index + 1,
            status: index === 0 ? 'expired' : 'voided',
          });
        }
        await db
          .update(assessmentAttempts)
          .set({ status: 'expired' })
          .where(eq(assessmentAttempts.id, ids[1]));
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
          await tx.insert(assessmentAttempts).values({
            id,
            expertId: expert.id,
            assessmentId: assessment.id,
            assessmentVersionId: version.id,
            attemptNumber: 1,
          });
        });
        return id;
      },
    },
    {
      rule: 'erased experts with personal data in applications',
      create: async (db) => {
        const [application] = await db.select().from(applications);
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

  async function fileOfAnOpsUser(db: Db): Promise<string> {
    const ops = await makeUser(db, 'ops');
    const id = newId();
    await db.insert(files).values({
      id,
      ownerUserId: ops.id,
      kind: 'contract',
      storageKey: id,
      contentType: 'application/pdf',
      sizeBytes: 1,
    });
    return id;
  }

  for (const { rule, create } of violations) {
    it(`stops, changes nothing and names the row: ${rule}`, async () => {
      const db = await seededAtCa6df7f();
      const id = await create(db);
      const before = await contents(db);

      const message = await messageOf(upgradeFileKeys(db));

      const [state] = await db.execute<{ applied: number; added: number }>(sql`
        SELECT
          (SELECT count(*) FROM drizzle.__drizzle_migrations)::int AS applied,
          (SELECT count(*) FROM pg_trigger WHERE tgname = 'users_guard_erasure')::int AS added
      `);
      expect(message).toContain(rule);
      expect(message).toContain(id);
      expect(message).not.toContain('SECRET');
      expect({ ...state }).toEqual({ applied: 3, added: 0 });
      expect(await contents(db)).toEqual(before);
    });
  }

  it('accepts attempts that a later version with a higher limit allowed', async () => {
    const db = await seededAtCa6df7f();
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts: 1 });
    const laterVersion = newId();
    await db.insert(assessmentVersions).values({
      id: laterVersion,
      assessmentId: assessment.id,
      version: 2,
      content: {},
      passScore: 70,
      maxAttempts: 3,
      publishedAt: new Date(),
      createdBy: ops.id,
    });
    for (const [index, versionId] of [version.id, laterVersion, laterVersion].entries()) {
      await db.insert(assessmentAttempts).values({
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: versionId,
        attemptNumber: index + 1,
        status: 'expired',
      });
    }

    expect(await upgradeFileKeys(db)).toHaveLength(5);
  });
});
