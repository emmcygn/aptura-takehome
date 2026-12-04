import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import type { eraseFakeProviderStates } from './erasure-fake-providers.js';
import { newId } from './ids.js';
import {
  contracts,
  events,
  expertProfiles,
  fakeProviderStates,
  fakeOperations,
  fakePdfArtifacts,
  files,
  projectAssignments,
  projectCallInvitees,
  projectCalls,
  sessions,
  users,
} from './schema/index.js';
import { seed } from './seed.js';
import { SQLSTATE, rejectionOf } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

it('requires a transaction for both erasure entry points', () => {
  expectTypeOf<Db>().not.toExtend<Parameters<typeof eraseExpertPersonalData>[0]>();
  expectTypeOf<Db>().not.toExtend<Parameters<typeof eraseFakeProviderStates>[0]>();
});

describe('database erasure', () => {
  let database: TestDatabase | undefined;
  let db: Db;

  // Runs against the seed, which has an expert with every kind of row.
  beforeAll(async () => {
    database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    db = createDb(database.url, { max: 2 });
    await seed(db, { password: 'erasure-test-password' });
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.drop();
  });

  async function expertByEmail(email: string) {
    const [row] = await db
      .select({
        id: users.id,
        fullName: users.fullName,
        phoneNormalized: expertProfiles.phoneNormalized,
      })
      .from(users)
      .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
      .where(eq(users.email, email));
    if (!row) throw new Error(`no seeded expert ${email}`);
    return row;
  }

  /** Every table and how many of its rows contain `needle` in any column. */
  /** With `word`, the needle must be a whole word, so "Ines" skips "business". */
  async function tablesContaining(
    needle: string,
    { word = false } = {},
  ): Promise<Record<string, number>> {
    const tables = await db.execute<{ name: string }>(sql`
    SELECT tablename::text AS name FROM pg_tables WHERE schemaname = 'public'
  `);
    const hits: Record<string, number> = {};
    for (const table of tables) {
      const [row] = await db.execute<{ total: number }>(sql`
      SELECT count(*)::int AS total FROM ${sql.identifier(table.name)} AS r
      WHERE ${word ? sql`r::text ~* ${`\\m${needle}\\M`}` : sql`r::text ILIKE ${`%${needle}%`}`}
    `);
      if (row && row.total > 0) hits[table.name] = row.total;
    }
    return hits;
  }

  /** A fake e-sign envelope, as the adapter stores it. */
  async function makeEnvelope(
    expert: { id: string; fullName: string },
    ref: string,
    extra: Record<string, string> = {},
  ) {
    await db.insert(fakeProviderStates).values({
      ref,
      expertId: expert.id,
      value: {
        html: `<p>Agreement with ${expert.fullName}</p>`,
        signer: { name: expert.fullName, email: 'signer@example.test' },
        ...extra,
      },
    });
  }

  describe('eraseExpertPersonalData and the fake providers', () => {
    it('deletes their state, and returns a signed PDF that has no files row yet', async () => {
      const expert = await expertByEmail('keiko.tanaka@example.com');
      const other = await expertByEmail('hugo.almeida@example.com');
      const orphanKey = 'document/contracts/orphan/signed.pdf';
      const ref = `fake-env-${newId()}`;
      const [assignment] = await db
        .select({ projectId: projectAssignments.projectId })
        .from(projectAssignments)
        .where(eq(projectAssignments.expertId, expert.id))
        .limit(1);
      const [ops] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.role, 'ops'))
        .limit(1);
      if (assignment === undefined || ops === undefined) throw new Error('missing call fixture');
      const callId = newId();
      await db.insert(projectCalls).values({
        id: callId,
        projectId: assignment.projectId,
        kind: 'one_to_one',
        title: 'Erasure check',
        startsAt: new Date(),
        durationMinutes: 30,
        createdBy: ops.id,
      });
      await db.insert(projectCallInvitees).values({ callId, expertId: expert.id });
      await db.insert(fakeOperations).values({ ref });
      await makeEnvelope(expert, ref, { signedPdfKey: orphanKey });
      await makeEnvelope(other, 'fake-env-other');

      const result = await db.transaction((tx) =>
        eraseExpertPersonalData(tx, expert.id, { actorUserId: null }),
      );

      expect(result.fakePdfKeys).toContain(orphanKey);
      expect(
        await db
          .select()
          .from(projectCallInvitees)
          .where(eq(projectCallInvitees.expertId, expert.id)),
      ).toEqual([]);
      expect(await db.select().from(fakeOperations).where(eq(fakeOperations.ref, ref))).toEqual([
        { ref },
      ]);
      const [artifact] = await db
        .select()
        .from(fakePdfArtifacts)
        .where(eq(fakePdfArtifacts.storageKey, orphanKey));
      expect(artifact).toMatchObject({ cleanupRef: ref, envelopeRef: null, canPromote: false });
      const left = await db.select({ ref: fakeProviderStates.ref }).from(fakeProviderStates);
      expect(left).toEqual([{ ref: 'fake-env-other' }]);
    });

    it('never returns the PDF of a signed contract that is under a legal hold', async () => {
      const expert = await expertByEmail('ines.castillo@example.com');
      const [held] = await db
        .select({ storageKey: files.storageKey })
        .from(contracts)
        .innerJoin(files, eq(files.id, contracts.signedFileId))
        .where(eq(contracts.expertId, expert.id));
      if (!held) throw new Error('the seed has no signed contract for this expert');
      await makeEnvelope(expert, 'fake-env-held', { signedPdfKey: held.storageKey });

      // Rolled back: the next test erases the same expert without the hold.
      const rollback = new Error('rollback');
      await expect(
        db.transaction(async (tx) => {
          const result = await eraseExpertPersonalData(tx, expert.id, { actorUserId: null });
          expect(result.storageKeys).not.toContain(held.storageKey);
          expect(result.fakePdfKeys).not.toContain(held.storageKey);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    });
  });

  describe('eraseExpertPersonalData', () => {
    it('leaves no trace of seeded names, emails or phones once the legal hold is lifted', async () => {
      const expert = await expertByEmail('ines.castillo@example.com');
      await db.insert(sessions).values({
        userId: expert.id,
        tokenHash: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 1000),
        ip: '203.0.113.9',
        userAgent: 'Ines Castillo browser',
      });
      const before = await tablesContaining('castillo');
      expect(await tablesContaining('Ines', { word: true })).not.toEqual({});

      const approved = await db
        .select({ id: contracts.id })
        .from(contracts)
        .where(and(eq(contracts.expertId, expert.id), isNotNull(contracts.signedAt)));
      const result = await db.transaction((tx) =>
        eraseExpertPersonalData(tx, expert.id, {
          actorUserId: null,
          keepSignedContracts: false,
          approvedSignedContractIds: approved.map(({ id }) => id),
        }),
      );

      expect(Object.keys(before)).toEqual(
        expect.arrayContaining(['users', 'expert_profiles', 'files', 'contracts']),
      );
      expect(await tablesContaining('castillo')).toEqual({});
      expect(await tablesContaining('Ines', { word: true })).toEqual({});
      expect(await tablesContaining(expert.phoneNormalized ?? 'no phone seeded')).toEqual({});
      const retired = await db
        .select({ kind: files.kind, storageKey: files.storageKey, deletedAt: files.deletedAt })
        .from(files)
        .where(eq(files.ownerUserId, expert.id));
      const demo = retired.find(({ kind }) => kind === 'cv');
      expect(demo?.deletedAt).toBeInstanceOf(Date);
      expect(result.storageKeys).not.toContain(demo?.storageKey);
      expect(result.storageKeys).toEqual(
        retired.filter(({ kind }) => kind === 'contract').map(({ storageKey }) => storageKey),
      );
      expect(result.storageKeys).toHaveLength(1);
      expect(result.identityChecks).toHaveLength(1);
    });

    it('keeps the rows, so history and counts survive', async () => {
      const expert = await expertByEmail('jonas.weber@example.com');
      const count = async (table: string) => {
        const [row] = await db.execute<{ total: number }>(sql`
        SELECT count(*)::int AS total FROM ${sql.identifier(table)} WHERE expert_id = ${expert.id}
      `);
        return row?.total ?? 0;
      };
      const tables = ['applications', 'contracts', 'project_assignments', 'notes', 'events'];
      const before = await Promise.all(tables.map(count));

      await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));

      const after = await Promise.all(tables.map(count));
      // One more event: the erasure itself.
      expect(after).toEqual([...before.slice(0, 4), (before[4] ?? 0) + 1]);
      const [erasure] = await db
        .select()
        .from(events)
        .where(sql`${events.expertId} = ${expert.id} AND ${events.type} = 'user.erased'`);
      expect(erasure?.actorRole).toBe('system');
    });

    it('keeps signed contracts by default and erases everything else', async () => {
      // Jonas was erased above with the default legal hold.
      const hits = await tablesContaining('Jonas Weber');

      expect(Object.keys(hits)).toEqual(['contracts']);
    });

    it('gives every erased user a different normalised email, so they are not flagged as duplicates', async () => {
      const rows = await db
        .select({ normalized: users.emailNormalized })
        .from(users)
        .where(sql`${users.anonymizedAt} IS NOT NULL`);

      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(new Set(rows.map((row) => row.normalized)).size).toBe(rows.length);
    });

    it('refuses an id that is not an expert', async () => {
      const [ops] = await db.select().from(users).where(eq(users.role, 'ops'));

      await expect(
        db.transaction((tx) => eraseExpertPersonalData(tx, ops?.id ?? '', { actorUserId: null })),
      ).rejects.toThrow(/No expert/);
    });

    it('does NOT clean event payloads: personal data written there stays forever', async () => {
      // The tests above find nothing because the seed only writes ids and enums
      // to payloads, not because erasure or the database cleans them. Only the
      // API's recordEvent (registered types, strict payloads) keeps it that way.
      const expert = await expertByEmail('hugo.almeida@example.com');
      const eventId = newId();
      await db.insert(events).values({
        id: eventId,
        actorRole: 'system',
        type: 'user.imported',
        subjectType: 'user',
        subjectId: expert.id,
        expertId: expert.id,
        payload: { email: 'keiko.leaked@example.com' },
      });

      await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
      const redaction = await rejectionOf(
        db.update(events).set({ payload: {} }).where(eq(events.id, eventId)),
      );

      expect(await tablesContaining('keiko.leaked@example.com')).toEqual({ events: 1 });
      expect(redaction).toEqual({ code: SQLSTATE.restrictViolation, constraint: null });
    });
  });
});
