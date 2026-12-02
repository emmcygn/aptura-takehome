import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, inject, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import { MIGRATIONS_FOLDER, runMigrations } from './migrate.js';
import { openTransaction } from './testing/concurrency.js';
import { rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createScratchDatabase } from './testing/scratch.js';

/*
 * Upgrading a database that already has data. The Talent files are found by
 * what's in them, so this works if they're later combined into one. It only
 * uses stages a real upgrade can stop at: before, between or after whole files.
 */

interface Entry {
  tag: string;
  when: number;
}
const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
) as { entries: Entry[] };
const textOf = ({ tag }: Entry) => readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8');
const BREAK = '--> statement-breakpoint';

const isTalent = (entry: Entry) =>
  /HAND-WRITTEN TALENT|CREATE TABLE "talent_sweep_positions"/.test(textOf(entry));
const first = journal.entries.findIndex(isTalent);
const last = journal.entries.findLastIndex(isTalent);
const before = journal.entries.slice(0, first);
const talent = journal.entries.slice(first, last + 1);

const TABLES = [
  'credential_reviews',
  'cv_parses',
  'cv_work_grants',
  'profile_fields',
  'profile_suggestions',
  'project_match_rules',
  'talent_profiles',
  'talent_sweep_positions',
];

/** A migrations folder with these files. Any in `changed` use that text instead. */
function folderOf(entries: Entry[], changed: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'aptura-talent-upgrade-'));
  mkdirSync(join(folder, 'meta'));
  for (const entry of entries) {
    writeFileSync(join(folder, `${entry.tag}.sql`), changed[entry.tag] ?? textOf(entry));
  }
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
  return folder;
}
const migrate = (db: Db, folder: string) => runMigrations(db, { migrationsFolder: folder });

async function withDatabase(work: (db: Db, url: string) => Promise<void>) {
  const scratch = await createScratchDatabase(inject('databaseUrl'));
  const db = createDb(scratch.url, { max: 4 });
  try {
    await work(db, scratch.url);
  } finally {
    await db.$client.end();
    await scratch.drop();
  }
}

/** Everything the migrations define, so two databases can be compared. */
async function definitions(db: Db) {
  const read = async (query: ReturnType<typeof sql>) => [...(await db.execute(query))];
  return {
    columns: await read(sql`
      SELECT c.relname::text AS "table", a.attname::text AS name,
             format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
             a.attgenerated::text AS generated, a.attidentity::text AS identity,
             pg_get_expr(d.adbin, d.adrelid) AS "default"
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY 1, 2`),
    constraints: await read(sql`
      SELECT conrelid::regclass::text AS "table", conname::text AS name,
             pg_get_constraintdef(oid) AS rule, condeferrable AS deferrable,
             convalidated AS validated
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`),
    indexes: await read(sql`
      SELECT i.indexrelid::regclass::text AS name, pg_get_indexdef(i.indexrelid) AS rule,
             i.indisvalid AS valid
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`),
    triggers: await read(sql`
      SELECT t.tgrelid::regclass::text AS "table", t.tgname::text AS name,
             pg_get_triggerdef(t.oid) AS rule, t.tgenabled::text AS enabled
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal ORDER BY 1, 2`),
    functions: await read(sql`
      SELECT p.oid::regprocedure::text AS name, md5(p.prosrc) AS body, p.prosecdef AS definer,
             p.proconfig::text AS settings, p.proacl::text AS access
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1`),
    views: await read(sql`
      SELECT schemaname::text AS schema, viewname::text AS name, definition FROM pg_views
      WHERE schemaname IN ('public', 'drizzle') ORDER BY 1, 2`),
  };
}

/** Every row in every public table, including times, and which migrations have run. */
async function contents(db: Db) {
  const tables = await db.execute<{ name: string }>(sql`
    SELECT tablename::text AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
  const rows: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    rows[name] = [
      ...(await db.execute(
        sql`SELECT to_jsonb(t) AS row FROM public.${sql.identifier(name)} t ORDER BY 1`,
      )),
    ];
  }
  const applied = [
    ...(await db.execute(
      sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at`,
    )),
  ];
  return { rows, applied };
}

const everything = async (db: Db) => ({ ...(await definitions(db)), ...(await contents(db)) });

const AT = '2026-01-01T12:00:00.123456Z';

/** People, a project and a CV that were there before Talent. */
async function addOldData(db: Db) {
  const ids = {
    expert: newId(),
    erased: newId(),
    ops: newId(),
    project: newId(),
    file: newId(),
    oldFile: newId(),
  };
  for (const [id, role] of [
    [ids.expert, 'expert'],
    [ids.erased, 'expert'],
    [ids.ops, 'ops'],
  ] as const) {
    await db.execute(sql`INSERT INTO public.users
      (id, email, role, full_name, password_hash, created_at, updated_at)
      VALUES (${id}, ${`${id}@example.test`}, ${role}, 'Test Person', 'not-a-real-hash',
              ${AT}, ${AT})`);
  }
  await db.execute(sql`INSERT INTO public.projects (id, name, created_by, created_at, updated_at)
    VALUES (${ids.project}, 'Existing project', ${ids.ops}, ${AT}, ${AT})`);
  for (const [id, owner] of [
    [ids.file, ids.expert],
    [ids.oldFile, ids.erased],
  ]) {
    await db.execute(sql`INSERT INTO public.files
      (id, owner_user_id, kind, storage_key, content_type, size_bytes, created_at)
      VALUES (${id}, ${owner}, 'cv', ${`cv/test/${id}`}, 'text/plain', 10, ${AT})`);
  }
  await db.execute(sql`UPDATE public.expert_profiles
    SET skills = ARRAY['sql'], domains = ARRAY['finance'] WHERE user_id = ${ids.expert}`);
  await db.execute(sql`UPDATE public.users SET anonymized_at = ${AT} WHERE id = ${ids.erased}`);
  return ids;
}
type Ids = Awaited<ReturnType<typeof addOldData>>;

const addParse = (db: Db, id: string, expert: string, file: string, order = 1) =>
  db.execute(sql`INSERT INTO public.cv_parses
    (id, expert_id, file_id, upload_order, attempts_allowed, accepted_at)
    VALUES (${id}, ${expert}, ${file}, ${order}, 5, ${AT})`);

/** The new tables work with the old rows, and their guards, checks and triggers are on. */
async function expectWorking(db: Db, ids: Ids) {
  const parse = newId();
  const { expert, ops, project } = ids;
  await db.execute(sql`INSERT INTO public.talent_profiles (expert_id, updated_at)
    VALUES (${expert}, ${AT})`);
  await addParse(db, parse, expert, ids.file);
  await db.execute(sql`INSERT INTO public.cv_work_grants (id, expert_id, parse_id, kind)
    VALUES (${newId()}, ${expert}, ${parse}, 'initial')`);
  await db.execute(sql`INSERT INTO public.profile_fields
    (expert_id, field, value, protected, source_parse_id)
    VALUES (${expert}, 'skills', '[]', false, ${parse})`);
  await db.execute(sql`INSERT INTO public.profile_suggestions (id, expert_id, parse_id, field)
    VALUES (${newId()}, ${expert}, ${parse}, 'skills')`);
  await db.execute(sql`INSERT INTO public.credential_reviews
    (id, expert_id, tag, fact_hash, decision, reviewed_by)
    VALUES (${newId()}, ${expert}, 'cfa', ${'a'.repeat(64)}, 'accepted', ${ops})`);
  await db.execute(sql`INSERT INTO public.project_match_rules (project_id, items, updated_by)
    VALUES (${project}, '[]', ${ops})`);
  const [changed] = await db.execute<{ touched: boolean }>(sql`
    UPDATE public.talent_profiles SET revision = 1 WHERE expert_id = ${expert}
    RETURNING updated_at > ${AT}::timestamptz AS touched`);
  expect(changed?.touched).toBe(true);

  const erased = { code: SQLSTATE.restrictViolation, constraint: 'expert_personal_data_erased' };
  expect(
    await rejectionOf(
      db.execute(sql`INSERT INTO public.talent_profiles (expert_id) VALUES (${ids.erased})`),
    ),
  ).toEqual(erased);
  expect(await rejectionOf(addParse(db, newId(), ids.erased, ids.oldFile))).toEqual(erased);
  expect(
    await rejectionOf(
      db.execute(sql`UPDATE public.cv_parses SET status = 'failed', failure_code = 'no_text',
        finished_at = now(), next_attempt_at = now() WHERE id = ${parse}`),
    ),
  ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'cv_parses_schedule_check' });
  // Someone else's file can't be used, even though it's already there.
  expect(await rejectionOf(addParse(db, newId(), expert, ids.oldFile, 2))).toEqual({
    code: SQLSTATE.foreignKeyViolation,
    constraint: 'cv_parses_file_owner_fk',
  });
}

it('finds every Talent file, together and in time order', () => {
  expect(first).toBeGreaterThan(0);
  expect(talent.every(isTalent)).toBe(true);
  const created = talent
    .flatMap((entry) => [...textOf(entry).matchAll(/CREATE TABLE "(\w+)"/g)])
    .map(([, name]) => name);
  expect(created.sort()).toEqual(TABLES);
  const times = journal.entries.map(({ when }) => when);
  expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
  // Each file is one transaction, so a failure undoes all of it.
  for (const entry of talent) expect(textOf(entry)).not.toContain('aptura:no-transaction');
});

it('keeps every existing row and rule, and the new tables work with them', async () => {
  await withDatabase(async (db) => {
    await migrate(db, folderOf(before));
    const ids = await addOldData(db);
    const old = await everything(db);
    expect(Object.keys(old.rows).filter((name) => TABLES.includes(name))).toEqual([]);

    // Stop after each whole file, as a failed deploy could.
    for (const [index] of talent.entries()) {
      const folder = folderOf([...before, ...talent.slice(0, index + 1)]);
      expect(await migrate(db, folder)).toHaveLength(1);
      expect(await migrate(db, folder)).toEqual([]);
      expect((await contents(db)).rows).toMatchObject(old.rows);
    }
    const upgraded = await everything(db);
    expect(Object.keys(upgraded.rows).sort()).toEqual([...Object.keys(old.rows), ...TABLES].sort());
    for (const name of TABLES) expect(upgraded.rows[name], name).toEqual([]);
    for (const part of [
      'columns',
      'constraints',
      'indexes',
      'triggers',
      'functions',
      'views',
    ] as const) {
      expect(upgraded[part], part).toEqual(expect.arrayContaining(old[part]));
    }
    expect(upgraded.functions).toEqual(old.functions);
    expect(upgraded.views).toEqual(old.views);
    await expectWorking(db, ids);
  });
}, 60_000);

it('gives exactly the same database as a new one, at the end of every Talent file', async () => {
  await withDatabase(async (upgraded) => {
    await migrate(upgraded, folderOf(before));
    await addOldData(upgraded);
    for (const [index] of talent.entries()) {
      const folder = folderOf([...before, ...talent.slice(0, index + 1)]);
      await migrate(upgraded, folder);
      await withDatabase(async (fresh) => {
        await migrate(fresh, folder);
        expect(await definitions(upgraded)).toEqual(await definitions(fresh));
      });
    }
    // Then everything after Talent, if anything is.
    await runMigrations(upgraded);
    await withDatabase(async (fresh) => {
      await runMigrations(fresh);
      expect(await definitions(upgraded)).toEqual(await definitions(fresh));
    });
  });
}, 60_000);

it('undoes the whole file if any statement fails, then works when run again', async () => {
  await withDatabase(async (db) => {
    await migrate(db, folderOf(before));
    const ids = await addOldData(db);
    for (const [index, entry] of talent.entries()) {
      const done = [...before, ...talent.slice(0, index)];
      const start = await everything(db);
      const statements = textOf(entry).split(BREAK);
      expect(statements.length).toBeGreaterThan(1);
      // Fail before the first statement, between each pair, and after the last.
      for (let at = 0; at <= statements.length; at += 1) {
        const broken = [...statements.slice(0, at), '\nSELECT 1/0;\n', ...statements.slice(at)];
        const folder = folderOf([...done, entry], { [entry.tag]: broken.join(BREAK) });
        expect(await rejectionOf(migrate(db, folder)), `${entry.tag} at ${at}`).toEqual({
          code: '22012',
          constraint: null,
        });
        expect((await contents(db)).applied, `${entry.tag} at ${at}`).toEqual(start.applied);
        expect(await definitions(db), `${entry.tag} at ${at}`).toEqual({
          columns: start.columns,
          constraints: start.constraints,
          indexes: start.indexes,
          triggers: start.triggers,
          functions: start.functions,
          views: start.views,
        });
      }
      expect(await everything(db)).toEqual(start);
      expect(await migrate(db, folderOf([...done, entry]))).toHaveLength(1);
    }
    await expectWorking(db, ids);
  });
}, 120_000);

it('undoes everything if it can’t lock a shared table in time, then works when run again', async () => {
  await withDatabase(async (db) => {
    await migrate(db, folderOf(before));
    const ids = await addOldData(db);
    const start = await everything(db);
    const folder = folderOf([...before, ...talent]);
    for (const write of [
      sql`UPDATE public.users SET full_name = full_name WHERE id = ${ids.ops}`,
      sql`UPDATE public.projects SET name = name WHERE id = ${ids.project}`,
      sql`UPDATE public.expert_profiles SET skills = skills WHERE user_id = ${ids.expert}`,
      sql`UPDATE public.files SET size_bytes = size_bytes WHERE id = ${ids.file}`,
    ]) {
      const writer = await openTransaction(db);
      try {
        await writer.tx.execute(write);
        expect(await rejectionOf(migrate(db, folder))).toEqual({ code: '55P03', constraint: null });
      } finally {
        await writer.rollback();
      }
      expect(await everything(db)).toEqual(start);
    }
    expect(await migrate(db, folder)).toHaveLength(talent.length);
    await expectWorking(db, ids);
  });
}, 60_000);
