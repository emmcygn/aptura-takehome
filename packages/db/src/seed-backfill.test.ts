import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { seedId } from './ids.js';
import { backfillSeedAgreements, seed } from './seed.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * M3: a database seeded before the seed wrote project-terms agreements has
 * none for the experts who accepted an offer (Liora, Soren), so ops can't
 * assign them. `pnpm db:backfill:agreements` writes only those.
 */

let database: TestDatabase;
let db: Db;

const usableAgreements = async () =>
  (
    await db.execute<{ email: string }>(sql`
      SELECT u.email FROM project_consents c
      JOIN users u ON u.id = c.expert_id
      WHERE c.status = 'active' AND c.expires_at > now() + interval '7 days'
        AND c.project_id <> ${seedId('final-demo:project:dcf')}
        AND c.offer_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM project_assignments pa WHERE pa.offer_id = c.offer_id
        )
      ORDER BY u.email`)
  ).map(({ email }) => email);

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 2 });
  await seed(db, { password: 'backfill-test-password' });
}, 120_000);

afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

describe('backfillSeedAgreements', () => {
  it('adds nothing on a database the current seed made', async () => {
    expect(await backfillSeedAgreements(db)).toEqual({ added: 0, experts: [] });
  });

  it('adds the missing agreements on an older seeded database, then 0 on a second run', async () => {
    const before = await usableAgreements();
    expect(before.length).toBeGreaterThan(0);
    // Make the database look like one seeded before the seed wrote agreements:
    // drop the unused (active) ones. Test setup only.
    await db.transaction(async (tx) => {
      // The evidence tables refuse deletes; this test database is ours to bend.
      await tx.execute(sql`ALTER TABLE agreement_addenda DISABLE TRIGGER USER`);
      await tx.execute(sql`ALTER TABLE project_consents DISABLE TRIGGER USER`);
      await tx.execute(sql`
        DELETE FROM agreement_addenda WHERE consent_id IN
          (SELECT id FROM project_consents WHERE status = 'active')`);
      await tx.execute(sql`DELETE FROM project_consents WHERE status = 'active'`);
      await tx.execute(sql`ALTER TABLE agreement_addenda ENABLE TRIGGER USER`);
      await tx.execute(sql`ALTER TABLE project_consents ENABLE TRIGGER USER`);
    });
    expect(await usableAgreements()).toEqual([]);

    const first = await backfillSeedAgreements(db);
    expect(first.added).toBe(before.length);
    expect(first.experts).toEqual(expect.arrayContaining(['liora.venn@example.com']));
    expect(await usableAgreements()).toEqual(before);
    const [addenda] = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM agreement_addenda d
      JOIN project_consents c ON c.id = d.consent_id WHERE c.status = 'active'`);
    expect(addenda?.n).toBe(before.length);

    expect(await backfillSeedAgreements(db)).toEqual({ added: 0, experts: [] });
    expect(await usableAgreements()).toEqual(before);
  });
});
