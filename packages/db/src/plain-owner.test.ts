import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { runMigrations } from './migrate.js';
import { contracts, events, notes, users } from './schema/index.js';
import { seed } from './seed.js';
import {
  SQLSTATE,
  makeAssessment,
  makeContractTemplate,
  makeUser,
  rejectionOf,
  type Rejection,
} from './testing/fixtures.js';
import { loadTestEnv } from './testing/index.js';
import { createScratchDatabase, runOnServer, scratchName } from './testing/scratch.js';

/*
 * A local stand-in for the RDS split: an administrator installs the extensions
 * and a plain database owner runs the migrations. It shows the migrations need
 * no superuser rights on stock Postgres. It says nothing about rds_superuser,
 * or about which extensions and versions RDS offers.
 *
 * The second half creates the application roles from "Roles and grants" in
 * docs/data-model.md, to show what the guards enforce once the application no
 * longer connects as the owner.
 *
 * Roles belong to the whole server, so each has a unique name, and only the
 * ones created here are dropped.
 */

const SERVER_URL = loadTestEnv().DATABASE_URL;

const ERASURE_ONLY: Rejection = {
  code: SQLSTATE.restrictViolation,
  constraint: 'contracts_signed_erasure_only',
};
const NO_PRIVILEGE: Rejection = { code: SQLSTATE.insufficientPrivilege, constraint: null };

/** Undo steps, run last to first, even when setting up fails half-way. */
const cleanups: (() => Promise<void>)[] = [];

let admin: Db;
let owner: Db;
let app: Db;
let eraser: Db;
let ownerRole: string;

interface Login {
  role: string;
  password: string;
}

async function createRole(what: string): Promise<Login> {
  const role = scratchName(what);
  const password = randomBytes(16).toString('hex');
  await runOnServer(
    SERVER_URL,
    `CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`,
  );
  cleanups.push(() => runOnServer(SERVER_URL, `DROP ROLE IF EXISTS "${role}"`));
  return { role, password };
}

function connect(url: string, login?: Login): Db {
  const target = new URL(url);
  if (login) {
    target.username = login.role;
    target.password = login.password;
  }
  const db = createDb(target.toString(), { max: 2 });
  cleanups.push(() => db.$client.end());
  return db;
}

async function cleanUp(): Promise<void> {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    // One failed step must not leave the rest behind.
    await cleanup().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, 'clean-up failed');
}

beforeAll(async () => {
  try {
    const ownerLogin = await createRole('owner');
    const appLogin = await createRole('app');
    const eraserLogin = await createRole('eraser');
    ownerRole = ownerLogin.role;
    const database = await createScratchDatabase(SERVER_URL, { owner: ownerRole });
    cleanups.push(() => database.drop());

    admin = connect(database.url);
    const extensions = sql.identifier('extension tools');
    await admin.execute(sql`CREATE SCHEMA ${extensions}`);
    for (const name of ['vector', 'citext', 'pg_trgm']) {
      await admin.execute(sql`CREATE EXTENSION ${sql.identifier(name)} WITH SCHEMA ${extensions}`);
    }
    owner = connect(database.url, ownerLogin);
    expect(await rejectionOf(runMigrations(owner))).toEqual({ code: '42704', constraint: null });
    for (const { role } of [ownerLogin, appLogin, eraserLogin]) {
      const name = sql.identifier(role);
      await admin.execute(sql`GRANT USAGE ON SCHEMA ${extensions} TO ${name}`);
      await admin.execute(sql`
        ALTER ROLE ${name} IN DATABASE ${sql.identifier(database.name)}
        SET search_path = public, ${extensions}
      `);
    }
    // LOGIN settings only apply to newly opened connections.
    owner = connect(database.url, ownerLogin);
    await runMigrations(owner);
    await seed(owner, { password: 'plain-owner-test-password' });

    // The grants from "Roles and grants".
    for (const { role } of [appLogin, eraserLogin]) {
      const name = sql.identifier(role);
      await owner.execute(sql`GRANT USAGE ON SCHEMA public TO ${name}`);
      await owner.execute(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${name}`,
      );
      await owner.execute(sql`REVOKE UPDATE, DELETE, TRUNCATE ON events FROM ${name}`);
    }
    const appName = sql.identifier(appLogin.role);
    await owner.execute(sql`REVOKE UPDATE ON users FROM ${appName}`);
    await owner.execute(
      sql`GRANT UPDATE (email, password_hash, full_name, status, updated_at) ON users TO ${appName}`,
    );
    await owner.execute(sql`
      GRANT EXECUTE ON FUNCTION public.clear_signed_contract_personal_data(uuid)
      TO ${sql.identifier(eraserLogin.role)}
    `);
    app = connect(database.url, appLogin);
    eraser = connect(database.url, eraserLogin);
  } catch (error) {
    await cleanUp();
    throw error;
  }
});

afterAll(cleanUp);

describe('a plain database owner', () => {
  it('migrated and seeded without superuser rights, and owns the tables', async () => {
    const [role] = await owner.execute<{ name: string; superuser: boolean }>(sql`
      SELECT rolname::text AS name, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user
    `);
    const [tables] = await owner.execute<{ total: number; owned: number }>(sql`
      SELECT count(*)::int AS total,
             (count(*) FILTER (WHERE tableowner = current_user))::int AS owned
      FROM pg_tables WHERE schemaname = 'public'
    `);

    expect({ ...role }).toEqual({ name: ownerRole, superuser: false });
    expect(tables?.owned).toBe(tables?.total);
    expect(tables?.total).toBeGreaterThan(20);
    expect(await runMigrations(owner)).toEqual([]);
  });

  it('cannot switch to replica mode, and a privileged session that can still cannot change events', async () => {
    const [event] = await owner.select({ id: events.id }).from(events).limit(1);

    const asOwner = await rejectionOf(owner.execute(sql`SET session_replication_role = replica`));
    const asAdmin = await rejectionOf(
      admin.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`DELETE FROM public.events WHERE id = ${event?.id ?? ''}`);
      }),
    );

    expect(asOwner).toEqual(NO_PRIVILEGE);
    expect(asAdmin).toEqual({ code: SQLSTATE.restrictViolation, constraint: null });
  });
});

describe('once the application no longer connects as the owner', () => {
  async function signedContract() {
    const ops = await makeUser(owner, 'ops');
    const expert = await makeUser(owner, 'expert');
    const { template, version } = await makeContractTemplate(owner, ops.id);
    const id = newId();
    await owner.insert(contracts).values({
      id,
      expertId: expert.id,
      templateId: template.id,
      templateVersionId: version.id,
      status: 'signed',
      signedAt: new Date(),
      signerName: 'Test Person',
    });
    return { id, expertId: expert.id };
  }

  it('the app role can still work: attempts, notes and other guarded writes', async () => {
    const ops = await makeUser(app, 'ops');
    const expert = await makeUser(app, 'expert');
    const { assessment, version } = await makeAssessment(app, ops.id);

    expect(await app.$count(users, eq(users.email, expert.email.toUpperCase()))).toBe(1);

    // Both triggers lock the users row, which needs UPDATE on one column of it.
    await app.execute(sql`
      INSERT INTO assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, attempt_number, responses)
      VALUES (${newId()}, ${expert.id}, ${assessment.id}, ${version.id}, 1, '{"a": 1}')
    `);
    await app.insert(notes).values({ expertId: expert.id, authorUserId: ops.id, body: 'Note' });

    expect(await app.$count(notes, eq(notes.expertId, expert.id))).toBe(1);
  });

  it('rejects an account created with an erasure marker as app and as owner', async () => {
    for (const connection of [app, owner]) {
      const id = newId();
      expect(
        await rejectionOf(
          connection.insert(users).values({
            id,
            email: `test-${id}@example.test`,
            role: 'expert',
            fullName: 'Test Person',
            passwordHash: 'test-hash',
            anonymizedAt: new Date(),
          }),
        ),
      ).toEqual({ code: '23001', constraint: 'users_anonymized_at_on_insert' });
      expect(await owner.$count(users, eq(users.id, id))).toBe(0);
    }
  });

  it('the app role cannot pose as erasure: no flag, no function call, no marker gets past', async () => {
    const { id, expertId } = await signedContract();
    const markErased = (db: Db) =>
      rejectionOf(db.execute(sql`UPDATE users SET anonymized_at = now() WHERE id = ${expertId}`));

    expect(await markErased(app)).toEqual(NO_PRIVILEGE);
    // Even for someone whom the real process has erased under a legal hold.
    await eraser.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
    expect(
      await rejectionOf(
        app.execute(sql`SELECT public.clear_signed_contract_personal_data(${expertId}::uuid)`),
      ),
    ).toEqual(NO_PRIVILEGE);
    expect(
      await rejectionOf(
        app.transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('aptura.erasing_expert', ${expertId}, true)`);
          await tx.update(contracts).set({ signerName: null }).where(eq(contracts.id, id));
        }),
      ),
    ).toEqual(ERASURE_ONLY);
    const [row] = await owner.select().from(contracts).where(eq(contracts.id, id));
    expect(row?.signerName).toBe('Test Person');
  });

  it('the erasure role can erase, with and without the legal hold, but not clear by hand', async () => {
    const { id, expertId } = await signedContract();
    const erase = (keepSignedContracts: boolean) =>
      eraser.transaction((tx) =>
        eraseExpertPersonalData(tx, expertId, { actorUserId: null, keepSignedContracts }),
      );

    await erase(true);
    const byHand = await rejectionOf(
      eraser.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('aptura.erasing_expert', ${expertId}, true)`);
        await tx.update(contracts).set({ signerName: null }).where(eq(contracts.id, id));
      }),
    );
    await erase(false);

    const [row] = await owner.select().from(contracts).where(eq(contracts.id, id));
    expect(byHand).toEqual(ERASURE_ONLY);
    expect(row?.signerName).toBeNull();
  });
});
