import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { eq, isNull, sql, type SQL } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { runMigrations } from './migrate.js';
import { contracts, events, files, notes, users } from './schema/index.js';
import { seed } from './seed.js';
import {
  SQLSTATE,
  makeAssessment,
  makeContractTemplate,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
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
let readonly: Db;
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
    const readonlyLogin = await createRole('readonly');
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
    for (const { role } of [ownerLogin, appLogin, eraserLogin, readonlyLogin]) {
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

    // The grants from "Roles and grants".
    await owner.execute(sql`
      REVOKE ALL ON SCHEMA drizzle FROM PUBLIC, ${sql.identifier(appLogin.role)},
        ${sql.identifier(eraserLogin.role)}, ${sql.identifier(readonlyLogin.role)}
    `);
    for (const { role } of [appLogin, eraserLogin]) {
      const name = sql.identifier(role);
      await owner.execute(sql`GRANT USAGE ON SCHEMA public TO ${name}`);
      await owner.execute(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${name}`,
      );
      await owner.execute(
        sql`REVOKE UPDATE, DELETE, TRUNCATE ON events, expert_cv_attachments, fake_operations FROM ${name}`,
      );
      await owner.execute(sql`REVOKE DELETE, TRUNCATE ON upload_objects FROM ${name}`);
      await owner.execute(sql`REVOKE TRUNCATE ON files, contracts FROM ${name}`);
      await owner.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${sql.identifier(ownerRole)}
        IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${name}`);
    }
    const appName = sql.identifier(appLogin.role);
    await owner.execute(sql`REVOKE UPDATE ON users FROM ${appName}`);
    await owner.execute(
      sql`GRANT UPDATE (email, password_hash, full_name, status, updated_at) ON users TO ${appName}`,
    );
    await owner.execute(sql`
      GRANT EXECUTE ON FUNCTION public.clear_signed_contract_personal_data(uuid, uuid[])
      TO ${sql.identifier(eraserLogin.role)}
    `);
    const reader = sql.identifier(readonlyLogin.role);
    await owner.execute(sql`GRANT USAGE ON SCHEMA public TO ${reader}`);
    // Listed tables only, with no default access. talent-readonly.test.ts checks the list.
    await owner.transaction(async (tx) => {
      const owns = sql.identifier(ownerRole);
      await tx.execute(sql`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${reader}`);
      await tx.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${owns} IN SCHEMA public
        REVOKE ALL ON TABLES FROM ${reader}`);
      await tx.execute(sql`ALTER DEFAULT PRIVILEGES FOR ROLE ${owns}
        REVOKE ALL ON TABLES FROM ${reader}`);
      await tx.execute(sql`
        GRANT SELECT ON
          application_steps, applications, assessment_attempt_grants, assessment_attempts,
          assessment_result_baselines, assessment_versions, assessments,
          contract_template_versions, contract_templates, contracts, events,
          expert_cv_attachments, expert_profiles, expert_step_results, fake_operations,
          fake_pdf_artifacts, fake_provider_states, files, identity_verifications,
          integrity_signals, job_dedupe_keys, job_steps, jobs, notes, notifications, offers,
          outbox_messages, processed_jobs, project_assignments, project_match_rules, projects,
          rate_limits, recovery_leases, sessions, upload_objects, users
        TO ${reader}
      `);
    });
    await seed(owner, { password: 'plain-owner-test-password' });
    app = connect(database.url, appLogin);
    eraser = connect(database.url, eraserLogin);
    readonly = connect(database.url, readonlyLogin);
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
  async function signedContract(withPdf = false) {
    const ops = await makeUser(owner, 'ops');
    const expert = await makeUser(owner, 'expert');
    const { template, version } = await makeContractTemplate(owner, ops.id);
    const id = newId();
    const fileId = withPdf ? newId() : null;
    const storageKey = newId();
    if (fileId) {
      await owner.insert(files).values({
        id: fileId,
        ownerUserId: expert.id,
        kind: 'contract',
        storageKey,
        originalFilename: 'Signed agreement.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1,
      });
    }
    await owner.insert(contracts).values({
      id,
      expertId: expert.id,
      templateId: template.id,
      templateVersionId: version.id,
      status: 'signed',
      signedAt: new Date(),
      signerName: 'Test Person',
      signedFileId: fileId,
    });
    return { id, expertId: expert.id, fileId, storageKey };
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

  it('keeps a late deletion job from deleting a newly signed PDF at a reused key', async () => {
    const original = await makeUser(owner, 'expert');
    const next = await makeUser(owner, 'expert');
    const ops = await makeUser(owner, 'ops');
    const { template, version } = await makeContractTemplate(owner, ops.id);
    const file = {
      id: newId(),
      ownerUserId: original.id,
      kind: 'contract' as const,
      storageKey: newId(),
      contentType: 'application/pdf',
      sizeBytes: 1,
      originalFilename: 'Personal name.pdf',
      sha256: 'a'.repeat(64),
    };
    await app.insert(files).values(file);
    const job = await eraser.transaction((tx) =>
      eraseExpertPersonalData(tx, original.id, { actorUserId: null }),
    );
    expect(job.storageKeys).toEqual([file.storageKey]);

    // All upload grants have expired. Model late delivery after an intervening upload and signature.
    const objects = new Map([[file.storageKey, 'original']]);
    const removed = await rejectionOrSuccess(
      app.delete(files).where(eq(files.id, file.id)).execute(),
    );
    const replacement = { ...file, id: newId(), ownerUserId: next.id };
    const reused = await rejectionOrSuccess(app.insert(files).values(replacement).execute());
    const nextContractId = newId();
    if (reused === 'succeeded') {
      objects.set(file.storageKey, 'held PDF');
      await app.insert(contracts).values({
        id: nextContractId,
        expertId: next.id,
        templateId: template.id,
        templateVersionId: version.id,
        status: 'signed',
        signedAt: new Date(),
        signedFileId: replacement.id,
      });
    }
    for (const key of job.storageKeys) objects.delete(key);
    const [signed] = await owner.select().from(contracts).where(eq(contracts.id, nextContractId));
    expect(signed && !objects.has(file.storageKey)).toBeFalsy();
    expect(removed).toEqual({ code: '23001', constraint: 'files_deleted_immutable' });
    expect(reused).toEqual({ code: '23505', constraint: 'files_storage_key_unique' });

    await app
      .update(files)
      .set({ purgedAt: new Date() })
      .where(sql`${eq(files.id, file.id)} AND ${isNull(files.purgedAt)}`);
    for (const connection of [app, eraser, owner]) {
      expect(await rejectionOf(connection.delete(files).where(eq(files.id, file.id)))).toEqual({
        code: '23001',
        constraint: 'files_deleted_immutable',
      });
    }
    expect(await rejectionOf(app.insert(files).values(replacement))).toEqual({
      code: '23505',
      constraint: 'files_storage_key_unique',
    });
    const [final] = await owner.select().from(files).where(eq(files.id, file.id));
    expect(final).toMatchObject({
      storageKey: file.storageKey,
      deletedAt: expect.any(Date),
      purgedAt: expect.any(Date),
      originalFilename: null,
      sha256: null,
    });
  });

  it('freezes every tombstone column and allows only one purge acknowledgement', async () => {
    const expert = await makeUser(owner, 'expert');
    const other = await makeUser(owner, 'expert');
    const id = newId();
    const deletedAt = new Date();
    await owner.insert(files).values({
      id,
      ownerUserId: expert.id,
      kind: 'cv',
      storageKey: newId(),
      contentType: 'application/pdf',
      sizeBytes: 1,
      originalFilename: 'Personal name.pdf',
      sha256: 'a'.repeat(64),
    });
    const where = eq(files.id, id);
    const immutable = { code: '23001', constraint: 'files_deleted_immutable' };
    const purgeOrder = { code: '23001', constraint: 'files_purge_order' };
    const rollback = new Error('discard unsafe file write');
    const update = (values: Partial<typeof files.$inferInsert>) =>
      rejectionOrSuccess(
        owner
          .transaction(async (tx) => {
            await tx.update(files).set(values).where(where);
            throw rollback;
          })
          .catch((error: unknown) => {
            if (error !== rollback) throw error;
          }),
      );
    expect.soft(await update({ purgedAt: deletedAt })).toEqual(purgeOrder);
    expect.soft(await update({ deletedAt, purgedAt: deletedAt })).toEqual(purgeOrder);
    expect.soft(await update({ deletedAt, storageKey: newId() })).toEqual(immutable);
    await owner.update(files).set({ deletedAt }).where(where);
    for (const values of [
      { id: newId() },
      { ownerUserId: other.id },
      { storageKey: newId() },
      { kind: 'contract' as const },
      { contentType: 'text/plain' },
      { sizeBytes: 2 },
      { originalFilename: 'Restored name' },
      { sha256: 'a'.repeat(64) },
      { deletedAt: null },
      { deletedAt: new Date(0) },
      { uploadedAt: new Date() },
      { createdAt: new Date(0) },
    ]) {
      expect.soft(await update(values)).toEqual(immutable);
    }
    expect.soft(await update({ purgedAt: new Date(deletedAt.getTime() - 1) })).toEqual(purgeOrder);
    const purgedAt = new Date(deletedAt.getTime() + 1);
    await owner.update(files).set({ purgedAt }).where(where);
    for (const value of [null, new Date(purgedAt.getTime() + 1)]) {
      expect(await rejectionOf(owner.update(files).set({ purgedAt: value }).where(where))).toEqual(
        immutable,
      );
    }
    const [final] = await owner.select().from(files).where(where);
    expect(final).toMatchObject({ deletedAt, purgedAt, originalFilename: null, sha256: null });
  });

  it('blocks pre-retired INSERT, upsert, MERGE and COPY rows, even in replica mode', async () => {
    const { id } = await makeUser(owner, 'expert');
    const insert = (key: string) => sql`
      INSERT INTO files (id, owner_user_id, kind, storage_key, content_type, size_bytes, deleted_at)
      VALUES (${newId()}, ${id}, 'cv', ${key}, 'application/pdf', 1, now())
    `;
    const key = newId();
    const error = { code: '23001', constraint: 'files_deleted_on_insert' };
    expect.soft(await rejectionOrSuccess(owner.execute(insert(key)))).toEqual(error);
    expect
      .soft(
        await rejectionOrSuccess(
          owner.execute(sql`${insert(key)} ON CONFLICT (storage_key) DO NOTHING`),
        ),
      )
      .toEqual(error);
    expect
      .soft(
        await rejectionOrSuccess(
          owner.execute(sql`
      MERGE INTO files AS f USING (VALUES (${newId()}::text)) AS v(key) ON f.storage_key = v.key
      WHEN NOT MATCHED THEN INSERT (id, owner_user_id, kind, storage_key, content_type, size_bytes, deleted_at)
      VALUES (${newId()}, ${id}, 'cv', v.key, 'application/pdf', 1, now())
    `),
        ),
      )
      .toEqual(error);
    expect
      .soft(
        await rejectionOrSuccess(
          admin.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL session_replication_role = replica`);
            await tx.execute(insert(newId()));
          }),
        ),
      )
      .toEqual(error);

    await expect
      .soft(
        owner.$client.begin(async (tx) => {
          const stream = await tx`
        COPY files (id, owner_user_id, kind, storage_key, content_type, size_bytes, deleted_at)
        FROM STDIN WITH (FORMAT csv)
      `.writable();
          await pipeline(
            Readable.from([
              `${newId()},${id},cv,${newId()},application/pdf,1,2026-12-01T00:00:00Z\n`,
            ]),
            stream,
          );
        }),
      )
      .rejects.toMatchObject({ code: error.code, constraint_name: error.constraint });
    expect(await owner.$count(files, eq(files.ownerUserId, id))).toBe(0);
  });

  it('rejects upsert changes to a retired row and restricts deleting its owner', async () => {
    const { id: ownerUserId } = await makeUser(owner, 'expert');
    const file = {
      id: newId(),
      ownerUserId,
      storageKey: newId(),
      kind: 'cv' as const,
      contentType: 'application/pdf',
      sizeBytes: 1,
    };
    await owner.insert(files).values(file);
    await owner.update(files).set({ deletedAt: new Date() }).where(eq(files.id, file.id));
    expect(
      await rejectionOrSuccess(
        app
          .insert(files)
          .values({ ...file, id: newId() })
          .onConflictDoUpdate({ target: files.storageKey, set: { deletedAt: null } })
          .execute(),
      ),
    ).toEqual({ code: '23001', constraint: 'files_deleted_immutable' });
    expect(await rejectionOf(owner.delete(users).where(eq(users.id, ownerUserId)))).toEqual({
      code: '23503',
      constraint: 'files_owner_user_id_users_id_fk',
    });
  });

  it.each(['files', 'users'])('blocks TRUNCATE CASCADE starting at %s', async (table) => {
    const { id: ownerUserId } = await makeUser(owner, 'expert');
    const id = newId();
    await owner.insert(files).values({
      id,
      ownerUserId,
      storageKey: id,
      kind: 'cv',
      contentType: 'application/pdf',
      sizeBytes: 1,
    });
    await owner.update(files).set({ deletedAt: new Date() }).where(eq(files.id, id));

    const rollback = new Error('discard successful truncate');
    let remaining = 1;
    const outcome = await rejectionOrSuccess(
      owner
        .transaction(async (tx) => {
          // Let the files guard decide this test instead of the independent event guard.
          await tx.execute(sql`ALTER TABLE public.events DISABLE TRIGGER events_no_truncate`);
          await tx.execute(sql`TRUNCATE public.${sql.identifier(table)} CASCADE`);
          remaining = await tx.$count(files, eq(files.id, id));
          throw rollback;
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
        }),
    );
    expect(remaining).toBe(1);
    expect(outcome).toEqual({ code: '23001', constraint: 'files_no_truncate' });
  });

  it.each(['app', 'eraser', 'owner'] as const)(
    'keeps a signed or voided PDF out of the deletion queue for %s',
    async (role) => {
      const { id, expertId, fileId, storageKey } = await signedContract(true);
      if (!fileId) throw new Error('missing PDF fixture');
      const writer = { app, eraser, owner }[role];
      const where = eq(files.id, fileId);
      const held = { code: '23001', constraint: 'files_signed_pdf_held' };
      const retire = () =>
        rejectionOrSuccess(
          writer.update(files).set({ deletedAt: new Date() }).where(where).execute(),
        );
      const active = await retire();
      await owner
        .update(contracts)
        .set({ status: 'voided', voidedAt: new Date() })
        .where(eq(contracts.id, id));
      const voided = await retire();
      const pending = await owner
        .select({ id: files.id })
        .from(files)
        .where(sql`${where} AND ${files.deletedAt} IS NOT NULL`);
      expect(pending).toEqual([]);
      expect(active).toEqual(held);
      expect(voided).toEqual(held);
      expect(await rejectionOrSuccess(writer.delete(files).where(where).execute())).toEqual(held);
      expect(
        await rejectionOrSuccess(
          writer.update(files).set({ purgedAt: new Date() }).where(where).execute(),
        ),
      ).toEqual(held);
      expect(
        await rejectionOrSuccess(
          writer.update(files).set({ storageKey: newId() }).where(where).execute(),
        ),
      ).toEqual(held);
      const next = await makeUser(owner, 'expert');
      expect(
        await rejectionOrSuccess(
          writer.update(files).set({ ownerUserId: next.id }).where(where).execute(),
        ),
      ).toEqual(held);
      const frozen = { code: '23001', constraint: 'contracts_signed_frozen' };
      expect(
        await rejectionOrSuccess(
          writer.update(contracts).set({ expertId: next.id }).where(eq(contracts.id, id)).execute(),
        ),
      ).toEqual(frozen);
      expect(
        await rejectionOrSuccess(writer.delete(contracts).where(eq(contracts.id, id)).execute()),
      ).toEqual(frozen);
      const [file] = await owner.select().from(files).where(where);
      expect(file).toMatchObject({
        storageKey,
        deletedAt: null,
        purgedAt: null,
        originalFilename: 'Signed agreement.pdf',
      });
      const result = await eraser.transaction((tx) =>
        eraseExpertPersonalData(tx, expertId, { actorUserId: null }),
      );
      expect(result.storageKeys).toEqual([]);
    },
  );

  it('prevents the owner from truncating the signed contracts that protect a PDF', async () => {
    const { id, expertId, storageKey } = await signedContract(true);
    const rollback = new Error('discard truncate attempt');
    let stillHeld = true;
    const truncate = (statement: SQL) =>
      rejectionOrSuccess(
        owner
          .transaction(async (tx) => {
            await tx.execute(statement);
            stillHeld &&= (await tx.$count(contracts, eq(contracts.id, id))) === 1;
            throw rollback;
          })
          .catch((error: unknown) => {
            if (error !== rollback) throw error;
          }),
      );
    // Postgres refuses this first, because another table references contracts.
    expect(await truncate(sql`TRUNCATE public.contracts`)).toEqual({
      code: '0A000',
      constraint: null,
    });
    // CASCADE gets past that, so the trigger has to refuse it.
    expect(await truncate(sql`TRUNCATE public.contracts CASCADE`)).toEqual({
      code: '23001',
      constraint: 'contracts_no_truncate',
    });
    expect(stillHeld).toBe(true);
    expect(await owner.$count(contracts, eq(contracts.id, id))).toBe(1);
    const result = await eraser.transaction((tx) =>
      eraseExpertPersonalData(tx, expertId, { actorUserId: null }),
    );
    expect(result.storageKeys).not.toContain(storageKey);
  });

  it('rejects direct hold release writes and reserves release execution for the eraser and owner', async () => {
    const { id, expertId, fileId } = await signedContract(true);
    if (!fileId) throw new Error('missing PDF fixture');
    const where = eq(contracts.id, id);
    const record = (connection: Db, value: Date | null) =>
      rejectionOrSuccess(
        connection.update(contracts).set({ holdReleasedAt: value }).where(where).execute(),
      );
    const immutable = { code: '23001', constraint: 'contracts_hold_release_immutable' };
    const [signed] = await owner.select().from(contracts).where(where);
    if (!signed) throw new Error('missing contract fixture');
    for (const writer of [app, eraser, owner]) {
      expect(await record(writer, new Date())).toEqual(immutable);
      expect(
        await rejectionOrSuccess(
          writer
            .insert(contracts)
            .values({ ...signed, id: newId(), holdReleasedAt: new Date() })
            .execute(),
        ),
      ).toEqual(immutable);
    }
    expect(await record(readonly, new Date())).toEqual(NO_PRIVILEGE);
    expect(
      await rejectionOrSuccess(
        readonly.update(files).set({ deletedAt: new Date() }).where(eq(files.id, fileId)).execute(),
      ),
    ).toEqual(NO_PRIVILEGE);
    for (const writer of [app, eraser, readonly]) {
      expect(
        await rejectionOrSuccess(
          writer.execute(sql`
        INSERT INTO drizzle.contract_hold_release (expert_id, contract_ids)
        VALUES (${expertId}::uuid, ARRAY[${id}::uuid])
      `),
        ),
      ).toEqual(NO_PRIVILEGE);
    }

    await eraser.transaction((tx) => eraseExpertPersonalData(tx, expertId, { actorUserId: null }));
    expect(await record(owner, new Date())).toEqual(immutable);
    const release = (writer: Db) =>
      writer.execute(sql`
      SELECT public.clear_signed_contract_personal_data(${expertId}::uuid, ARRAY[${id}::uuid])
    `);
    expect(await rejectionOrSuccess(release(app))).toEqual(NO_PRIVILEGE);
    expect(await rejectionOrSuccess(release(readonly))).toEqual(NO_PRIVILEGE);
    expect((await owner.select().from(contracts).where(where))[0]?.holdReleasedAt).toBeNull();
    const result = await eraser.transaction((tx) =>
      eraseExpertPersonalData(tx, expertId, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [id],
      }),
    );
    const [released] = await readonly.select().from(contracts).where(where);
    expect(result.storageKeys).toEqual([
      (await owner.select().from(files).where(eq(files.id, fileId)))[0]?.storageKey,
    ]);
    expect(released).toMatchObject({
      holdReleasedAt: expect.any(Date),
      signerName: null,
      signedFileId: fileId,
    });
    for (const writer of [app, eraser, owner]) {
      expect(await record(writer, null)).toEqual(immutable);
      expect(await record(writer, new Date(0))).toEqual(immutable);
    }
    expect(await release(eraser)).toEqual([]);
    expect((await owner.select().from(contracts).where(where))[0]).toEqual(released);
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
        app.execute(
          sql`SELECT public.clear_signed_contract_personal_data(${expertId}::uuid, ARRAY[${id}::uuid])`,
        ),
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
        eraseExpertPersonalData(
          tx,
          expertId,
          keepSignedContracts
            ? { actorUserId: null }
            : {
                actorUserId: null,
                keepSignedContracts: false as const,
                approvedSignedContractIds: [id],
              },
        ),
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
