import { createDb, type Db, users, type UserRole, newId } from '@aptura/db';
import { createTestDatabase, loadTestEnv, type TestDatabase } from '@aptura/db/testing';
import { afterAll, beforeAll } from 'vitest';

/** A migrated database of its own for the calling test file, dropped afterwards. */
export function useTestDatabase(): { readonly db: Db; readonly url: string } {
  let database: TestDatabase | undefined;
  let db: Db | undefined;

  beforeAll(async () => {
    database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    db = createDb(database.url);
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.drop();
  });

  return {
    get db() {
      if (db === undefined) throw new Error('the test database is not ready yet');
      return db;
    },
    get url() {
      if (database === undefined) throw new Error('the test database is not ready yet');
      return database.url;
    },
  };
}

/** Inserts a user who cannot sign in. Experts get their profile from the trigger. */
export async function insertUser(
  db: Db,
  role: UserRole,
): Promise<{ id: string; role: UserRole; email: string }> {
  const id = newId();
  const email = `${id}@example.test`;
  await db
    .insert(users)
    .values({ id, role, email, passwordHash: 'not-a-real-hash', fullName: 'Test Person' });
  return { id, role, email };
}
