import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { expertProfiles, users } from './schema/index.js';
import { makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * `profile.shared_facts_changed` checks that the user is an expert. Nobody can
 * write a profile for anyone else, so removing that check can't be shown to
 * change anything. These tests prove that, with every rule and guard on.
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

const KEY = {
  code: SQLSTATE.foreignKeyViolation,
  constraint: 'expert_profiles_user_is_expert_fk',
};
const CHECK = { code: SQLSTATE.checkViolation, constraint: 'expert_profiles_role_check' };

it('checks both rules on every write, and neither can wait until the commit', async () => {
  const rules = await db.execute(sql`
    SELECT conname::text AS name, condeferrable AS deferrable, convalidated AS validated,
           pg_get_constraintdef(oid) AS rule
    FROM pg_constraint
    WHERE conrelid = 'public.expert_profiles'::regclass
      AND conname IN ('expert_profiles_user_is_expert_fk', 'expert_profiles_role_check')
    ORDER BY conname
  `);
  expect([...rules]).toEqual([
    {
      name: 'expert_profiles_role_check',
      deferrable: false,
      validated: true,
      rule: "CHECK ((role = 'expert'::text))",
    },
    {
      name: 'expert_profiles_user_is_expert_fk',
      deferrable: false,
      validated: true,
      rule: 'FOREIGN KEY (user_id, role) REFERENCES users(id, role) ON DELETE CASCADE',
    },
  ]);
  const [off] = await db.execute<{ total: number }>(sql`
    SELECT count(*)::int AS total FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint
    WHERE c.conname = 'expert_profiles_user_is_expert_fk' AND t.tgenabled <> 'O'
  `);
  expect(off?.total).toBe(0);
});

it.each<[string, { code: string; constraint: string }, (tx: Tx, id: string) => Promise<unknown>]>([
  [
    'the user’s role',
    KEY,
    (tx, id) => tx.update(users).set({ role: 'ops' }).where(eq(users.id, id)),
  ],
  [
    'the profile’s role',
    CHECK,
    (tx, id) => tx.execute(sql`UPDATE expert_profiles SET role = 'ops' WHERE user_id = ${id}`),
  ],
  [
    'both roles in one statement',
    CHECK,
    (tx, id) =>
      tx.execute(sql`WITH changed AS (UPDATE users SET role = 'ops' WHERE id = ${id})
        UPDATE expert_profiles SET role = 'ops' WHERE user_id = ${id}`),
  ],
  [
    'the user’s role, after asking to check rules at the commit',
    KEY,
    async (tx, id) => {
      await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
      await tx.update(users).set({ role: 'ops' }).where(eq(users.id, id));
      throw new Error('The role changed before the commit');
    },
  ],
])('refuses to change %s while the profile exists', async (_what, rejection, change) => {
  const { id } = await makeUser(db, 'expert');
  expect(await rejectionOf(db.transaction((tx) => change(tx, id)))).toEqual(rejection);
  const rows = await db
    .select({ user: users.role, profile: expertProfiles.role })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(eq(expertProfiles.userId, id));
  expect(rows).toEqual([{ user: 'expert', profile: 'expert' }]);
});

it('refuses a profile for an ops user', async () => {
  const { id } = await makeUser(db, 'ops');
  expect(await rejectionOf(db.insert(expertProfiles).values({ userId: id }))).toEqual(KEY);
});

it('can only change the role once the profile is gone, and then nothing matches the event', async () => {
  const { id } = await makeUser(db, 'expert');
  const left = await db.transaction(async (tx) => {
    await tx.delete(expertProfiles).where(eq(expertProfiles.userId, id));
    await tx.update(users).set({ role: 'ops' }).where(eq(users.id, id));
    // The event's check starts from this row, whatever the user's role is.
    return tx.$count(expertProfiles, eq(expertProfiles.userId, id));
  });
  expect(left).toBe(0);
});
