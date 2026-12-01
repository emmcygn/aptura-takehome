import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { credentialReviews } from './schema/index.js';
import { openTransaction } from './testing/concurrency.js';
import { makeUser } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * The newest review counts, so its time must be when it was written. `now()`
 * is when the transaction started, which can put two reviews in the wrong order.
 */

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

it('orders reviews by when they were written, not when their transactions started', async () => {
  const { id: expertId } = await makeUser(db, 'expert');
  const reviewedBy = (await makeUser(db, 'ops')).id;
  const write = (tx: Tx, decision: 'accepted' | 'rejected') =>
    tx
      .insert(credentialReviews)
      .values({ expertId, tag: 'cfa', factHash: 'a'.repeat(64), decision, reviewedBy });

  // It starts first, but writes last.
  const early = await openTransaction(db);
  const late = await openTransaction(db);
  try {
    await write(late.tx, 'accepted');
    await late.commit();
    await write(early.tx, 'rejected');
    await early.commit();
  } finally {
    await early.rollback();
    await late.rollback();
  }
  const rows = await db
    .select({ decision: credentialReviews.decision })
    .from(credentialReviews)
    .where(eq(credentialReviews.expertId, expertId))
    .orderBy(credentialReviews.createdAt, credentialReviews.id);
  expect(rows.map(({ decision }) => decision)).toEqual(['accepted', 'rejected']);
});
