import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { runMigrations } from './migrate.js';
import { rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { loadTestEnv } from './testing/index.js';
import { createScratchDatabase, runOnServer, scratchName } from './testing/scratch.js';

/*
 * What `aptura_readonly` can reach. Each role here has a unique name, and only
 * these roles are dropped. The grants are the ones proposed for "Roles and
 * grants" in docs/data-model.md.
 */

const SERVER_URL = loadTestEnv().DATABASE_URL;
const DENIED = { code: SQLSTATE.insufficientPrivilege, constraint: null };

/** The six tables about an expert, and the recovery position. It can never read these. */
const PRIVATE = [
  'credential_reviews',
  'cv_parses',
  'cv_work_grants',
  'profile_fields',
  'profile_suggestions',
  'talent_profiles',
  'talent_sweep_positions',
];

function documentedSelects() {
  const docs = readFileSync(new URL('../../../docs/data-model.md', import.meta.url), 'utf8');
  const fail = () =>
    new Error('Cannot read the exact aptura_readonly SELECT grants in docs/data-model.md');
  const marker =
    '-- aptura_readonly reads only the tables listed here. Remove any wider access first.\n';
  const sqlBlocks = [...docs.matchAll(/```sql\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? '');
  const blocks = sqlBlocks.flatMap((text) =>
    text.startsWith(marker) ? [text.slice(marker.length)] : [],
  );
  const [block] = blocks;
  if (blocks.length !== 1 || !block) throw fail();
  // No other block can give the role access that this test doesn't grant and check.
  const others = sqlBlocks
    .filter((text) => !text.startsWith(marker))
    .flatMap((text) => text.replace(/--.*$/gm, '').split(';'));
  if (others.some((statement) => /GRANT\s+(?!USAGE\b)[\s\S]*\baptura_readonly\b/i.test(statement)))
    throw fail();
  const identifiers = (list: string) => {
    const names = list.split(',').map((name) => name.trim());
    if (names.some((name) => !/^[a-z][a-z_]*$/.test(name)) || new Set(names).size !== names.length)
      throw fail();
    return names;
  };
  const statements = block.split(';').map((statement) => statement.trim().replace(/\s+/g, ' '));
  const prelude = [
    'BEGIN',
    'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM aptura_readonly',
    'ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner IN SCHEMA public REVOKE ALL ON TABLES FROM aptura_readonly',
    'ALTER DEFAULT PRIVILEGES FOR ROLE aptura_owner REVOKE ALL ON TABLES FROM aptura_readonly',
  ];
  if (prelude.some((statement, index) => statements[index] !== statement)) throw fail();
  const [full, ...limited] = statements.slice(prelude.length);
  const fullList = full?.match(/^GRANT SELECT ON\s+([a-z_,\s]+)\s+TO aptura_readonly$/)?.[1];
  if (!fullList || limited.length !== 4 || limited[2] !== 'COMMIT' || limited[3] !== '')
    throw fail();
  const tables = identifiers(fullList);
  const columns = new Map<string, string[]>();
  for (const grant of limited.slice(0, 2)) {
    const [, list, table] =
      grant.match(
        /^GRANT SELECT \(([a-z_,\s]+)\)\s+ON public\.(expert_profiles|project_assignments) TO aptura_readonly$/,
      ) ?? [];
    if (!list || !table || columns.has(table) || tables.includes(table)) throw fail();
    columns.set(table, identifiers(list));
  }
  return { tables, columns };
}

const grants = documentedSelects();
const READABLE = [...grants.tables, ...grants.columns.keys()];

const cleanups: (() => Promise<void>)[] = [];
let admin: Db;
let owner: Db;
let reader: Db;
let names: { owner: string; app: string; reader: string };

async function createRole(what: string) {
  const role = scratchName(what);
  const password = randomBytes(16).toString('hex');
  await runOnServer(
    SERVER_URL,
    `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`,
  );
  cleanups.push(() => runOnServer(SERVER_URL, `DROP ROLE IF EXISTS "${role}"`));
  return { role, password };
}

function connect(url: string, login?: { role: string; password: string }): Db {
  const target = new URL(url);
  if (login) Object.assign(target, { username: login.role, password: login.password });
  const db = createDb(target.toString(), { max: 2 });
  cleanups.push(() => db.$client.end());
  return db;
}

async function cleanUp() {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, 'clean-up failed');
}

const tableList = (tables: readonly string[]) =>
  sql.join(
    tables.map((name) => sql`public.${sql.identifier(name)}`),
    sql`, `,
  );

/**
 * The proposed grants, in one transaction so there's never a gap. They also
 * take away everything the earlier ones gave. Revoking a table's access also
 * revokes access to its columns.
 */
async function grantReadonly(db: Db) {
  const [role, owns] = [sql.identifier(names.reader), sql.identifier(names.owner)];
  await db.transaction(async (tx) => {
    await tx.execute(sql`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`);
    await tx.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${owns} IN SCHEMA public
      REVOKE ALL ON TABLES FROM ${role}`);
    await tx.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${owns}
      REVOKE ALL ON TABLES FROM ${role}`);
    await tx.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
    await tx.execute(sql`GRANT SELECT ON ${tableList(grants.tables)} TO ${role}`);
    for (const [table, columns] of grants.columns) {
      const selection = sql.join(columns.map(sql.identifier), sql`, `);
      await tx.execute(
        sql`GRANT SELECT (${selection}) ON public.${sql.identifier(table)} TO ${role}`,
      );
    }
  });
}

/**
 * Every way the role could reach a private table: directly or by column, as
 * PUBLIC, through another role, or through a view or an owner's function.
 */
async function waysIn(db: Db | Tx): Promise<string[]> {
  const role = names.reader;
  const tables = sql`ARRAY[${sql.join(
    PRIVATE.map((name) => sql`${name}`),
    sql`, `,
  )}]::text[]`;
  const rows = await db.execute<{ way: string }>(sql`
    WITH RECURSIVE private AS (
      SELECT c.oid, c.relname::text AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY (${tables})
    ), dependent AS (
      SELECT oid FROM private
      UNION
      SELECT r.ev_class FROM dependent
      JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = dependent.oid
        AND d.classid = 'pg_rewrite'::regclass
      JOIN pg_rewrite r ON r.oid = d.objid
    )
    SELECT 'table ' || name || ' ' || p AS way FROM private,
      unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
      WHERE has_table_privilege(${role}, oid, p)
    UNION ALL
    SELECT 'column of ' || name || ' ' || p FROM private,
      unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) p
      WHERE has_any_column_privilege(${role}, oid, p)
    UNION ALL
    SELECT 'view ' || c.oid::regclass::text FROM dependent JOIN pg_class c USING (oid)
      WHERE c.relkind IN ('v', 'm') AND has_any_column_privilege(${role}, c.oid, 'SELECT')
    UNION ALL
    SELECT 'function ' || p.oid::regprocedure::text FROM pg_proc p
      WHERE p.prosecdef AND has_function_privilege(${role}, p.oid, 'EXECUTE')
        AND EXISTS (SELECT 1 FROM private WHERE pg_get_functiondef(p.oid) ~ ('\\m' || name || '\\M'))
    UNION ALL
    -- This also finds roles it doesn't inherit from but could switch to.
    SELECT 'member of ' || r.rolname FROM pg_roles r
      WHERE r.rolname <> ${role} AND pg_has_role(${role}, r.oid, 'MEMBER')
    ORDER BY 1
  `);
  return rows.map(({ way }) => way);
}

beforeAll(async () => {
  try {
    const ownerLogin = await createRole('owner');
    const appLogin = await createRole('app');
    const readerLogin = await createRole('readonly');
    names = { owner: ownerLogin.role, app: appLogin.role, reader: readerLogin.role };
    const database = await createScratchDatabase(SERVER_URL, { owner: names.owner });
    cleanups.push(() => database.drop());
    admin = connect(database.url);
    const extensions = sql.identifier('extension tools');
    await admin.execute(sql`CREATE SCHEMA ${extensions}`);
    for (const name of ['vector', 'citext', 'pg_trgm']) {
      await admin.execute(sql`CREATE EXTENSION ${sql.identifier(name)} WITH SCHEMA ${extensions}`);
    }
    for (const name of Object.values(names)) {
      await admin.execute(sql`GRANT USAGE ON SCHEMA ${extensions} TO ${sql.identifier(name)}`);
      await admin.execute(sql`ALTER ROLE ${sql.identifier(name)}
        IN DATABASE ${sql.identifier(database.name)} SET search_path = public, ${extensions}`);
    }
    owner = connect(database.url, ownerLogin);
    await runMigrations(owner);
    const [app, role, owns] = [names.app, names.reader, names.owner].map((name) =>
      sql.identifier(name),
    );
    await owner.execute(
      sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${app}`,
    );
    // Start with the grants documented today, which open everything, now and later.
    await owner.execute(sql`REVOKE ALL ON SCHEMA drizzle FROM PUBLIC, ${role}`);
    await owner.execute(sql`GRANT USAGE ON SCHEMA public TO ${role}`);
    await owner.execute(sql`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
    await owner.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${owns} IN SCHEMA public
      GRANT SELECT ON TABLES TO ${role}`);
    const found = await waysIn(owner);
    for (const name of PRIVATE) expect(found).toContain(`table ${name} SELECT`);

    await grantReadonly(owner);
    reader = connect(database.url, readerLogin);
  } catch (error) {
    await cleanUp();
    throw error;
  }
});

afterAll(cleanUp);

it('can read exactly the listed tables, and nothing else, whatever else there is', async () => {
  expect(READABLE.filter((name) => PRIVATE.includes(name))).toEqual([]);
  // Any relation, including views, and any table another team adds.
  const open = await owner.execute<{ name: string }>(sql`
    SELECT c.relname::text AS name FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND has_any_column_privilege(${names.reader}, c.oid, 'SELECT')
    ORDER BY 1`);
  expect(open.map(({ name }) => name)).toEqual([...READABLE].sort());
  expect(await waysIn(owner)).toEqual([]);
});

it.each(PRIVATE)('refuses every read of and write to %s', async (name) => {
  const table = sql`public.${sql.identifier(name)}`;
  const [column] = await owner.execute<{ name: string }>(sql`
    SELECT attname::text AS name FROM pg_attribute
    WHERE attrelid = ${`public.${name}`}::regclass AND attnum = 1`);
  const first = sql.identifier(column?.name ?? 'missing');
  for (const statement of [
    sql`SELECT * FROM ${table}`,
    sql`SELECT ${first} FROM ${table}`,
    sql`SELECT count(*) FROM ${table}`,
    sql`SELECT EXISTS (SELECT 1 FROM ${table})`,
    sql`SELECT 1 FROM ${table} FOR UPDATE`,
    sql`INSERT INTO ${table} DEFAULT VALUES`,
    sql`UPDATE ${table} SET ${first} = NULL`,
    sql`DELETE FROM ${table}`,
    sql`TRUNCATE ${table}`,
    sql`CREATE TEMPORARY TABLE copied AS SELECT * FROM ${table}`,
  ]) {
    expect(await rejectionOf(reader.execute(statement))).toEqual(DENIED);
  }
  const lock = reader.transaction((tx) =>
    tx.execute(sql`LOCK TABLE ${table} IN ACCESS SHARE MODE`),
  );
  expect(await rejectionOf(lock)).toEqual(DENIED);
});

it('can still read every listed table, but not change any or see migration records', async () => {
  for (const name of READABLE) {
    const table = sql`public.${sql.identifier(name)}`;
    if (grants.tables.includes(name)) await reader.execute(sql`SELECT * FROM ${table} LIMIT 1`);
    for (const statement of [
      sql`INSERT INTO ${table} DEFAULT VALUES`,
      sql`DELETE FROM ${table}`,
      sql`TRUNCATE ${table}`,
    ]) {
      expect(await rejectionOf(reader.execute(statement)), name).toEqual(DENIED);
    }
  }
  expect(
    await rejectionOf(reader.execute(sql`SELECT * FROM drizzle.__drizzle_migrations`)),
  ).toEqual(DENIED);
});

it.each([...grants.columns])(
  'can only select the documented columns of %s',
  async (name, allowed) => {
    const table = sql`public.${sql.identifier(name)}`;
    const columns = await owner.execute<{ name: string }>(sql`
    SELECT attname::text AS name FROM pg_attribute
    WHERE attrelid = ${`public.${name}`}::regclass AND attnum > 0 AND NOT attisdropped
  `);
    expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining(allowed));
    for (const column of columns) {
      const select = reader.execute(
        sql`SELECT ${sql.identifier(column.name)} FROM ${table} LIMIT 1`,
      );
      if (allowed.includes(column.name)) await select;
      else expect(await rejectionOf(select), column.name).toEqual(DENIED);
    }
    expect(await rejectionOf(reader.execute(sql`SELECT * FROM ${table}`))).toEqual(DENIED);

    await owner.execute(sql`ALTER TABLE ${table} ADD COLUMN talent_future_private int`);
    try {
      for (let run = 0; run < 2; run++) {
        expect(
          await rejectionOf(reader.execute(sql`SELECT talent_future_private FROM ${table}`)),
        ).toEqual(DENIED);
        await grantReadonly(owner);
      }
    } finally {
      await owner.execute(sql`ALTER TABLE ${table} DROP COLUMN talent_future_private`);
    }
  },
);

it('can’t read a new table or view, even after the grants run again', async () => {
  await owner.execute(sql`CREATE TABLE public.talent_future_private (id int)`);
  await owner.execute(
    sql`CREATE VIEW public.talent_future_view AS SELECT expert_id FROM public.talent_profiles`,
  );
  try {
    for (let run = 0; run < 2; run += 1) {
      for (const name of ['talent_future_private', 'talent_future_view']) {
        expect(
          await rejectionOf(reader.execute(sql`SELECT * FROM public.${sql.identifier(name)}`)),
          name,
        ).toEqual(DENIED);
      }
      expect(await waysIn(owner)).toEqual([]);
      await grantReadonly(owner);
    }
  } finally {
    await owner.execute(sql`DROP VIEW public.talent_future_view`);
    await owner.execute(sql`DROP TABLE public.talent_future_private`);
  }
});

/** Each one opens a way in, then is undone. They prove `waysIn` finds each kind. */
it.each<[string, RegExp, () => SQL[]]>([
  [
    'a table grant',
    /^table talent_profiles SELECT$/,
    () => [sql`GRANT SELECT ON public.talent_profiles TO ${sql.identifier(names.reader)}`],
  ],
  [
    'a write grant',
    /^table cv_parses UPDATE$/,
    () => [sql`GRANT UPDATE ON public.cv_parses TO ${sql.identifier(names.reader)}`],
  ],
  [
    'a column grant',
    /^column of cv_parses SELECT$/,
    () => [sql`GRANT SELECT (text) ON public.cv_parses TO ${sql.identifier(names.reader)}`],
  ],
  [
    'a grant to everyone',
    /^table profile_fields SELECT$/,
    () => [sql`GRANT SELECT ON public.profile_fields TO PUBLIC`],
  ],
  [
    'a role it inherits from',
    /^table credential_reviews SELECT$/,
    () => [
      sql`GRANT ${sql.identifier(names.app)} TO ${sql.identifier(names.reader)} WITH INHERIT TRUE`,
    ],
  ],
  [
    'a role it can only switch to',
    /^member of /,
    () => [
      sql`GRANT ${sql.identifier(names.app)} TO ${sql.identifier(names.reader)}
        WITH INHERIT FALSE, SET TRUE`,
    ],
  ],
  [
    'a view of a view',
    /^view public\.outer_view$|^view outer_view$/,
    () => [
      sql`CREATE VIEW public.inner_view AS SELECT * FROM public.talent_sweep_positions`,
      sql`CREATE VIEW public.outer_view AS SELECT name FROM public.inner_view`,
      sql`GRANT SELECT ON public.outer_view TO ${sql.identifier(names.reader)}`,
    ],
  ],
  [
    'a column of a saved view',
    /^view (public\.)?saved_view$/,
    () => [
      sql`CREATE MATERIALIZED VIEW public.saved_view AS SELECT expert_id FROM public.cv_work_grants`,
      sql`GRANT SELECT (expert_id) ON public.saved_view TO ${sql.identifier(names.reader)}`,
    ],
  ],
  [
    'an owner’s function anyone can run',
    /^function (public\.)?leak\(\)$/,
    () => [
      sql`CREATE FUNCTION public.leak() RETURNS bigint LANGUAGE sql SECURITY DEFINER
        AS 'SELECT count(*) FROM public.profile_suggestions'`,
    ],
  ],
])('would notice %s', async (_what, way, open) => {
  const undo = new Error('undo');
  let found: string[] = [];
  await expect(
    admin.transaction(async (tx) => {
      for (const statement of open()) await tx.execute(statement);
      found = await waysIn(tx);
      throw undo;
    }),
  ).rejects.toBe(undo);
  expect(
    found.some((entry) => way.test(entry)),
    found.join('\n'),
  ).toBe(true);
  expect(await waysIn(owner)).toEqual([]);
});
