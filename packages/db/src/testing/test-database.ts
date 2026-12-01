import postgres from 'postgres';
import { createDb } from '../client.js';
import { newId } from '../ids.js';
import { runMigrations } from '../migrate.js';

export interface TestDatabase {
  /** Connection URL of the new, fully migrated database. */
  url: string;
  /** Drop the database. Call it in teardown. */
  drop(): Promise<void>;
}

/**
 * Create a throwaway database on the server in `serverUrl`, migrate it, and
 * return its URL. Each call gets its own database, so test files and parallel
 * runs cannot see each other's rows. Only the database created here is ever
 * dropped.
 */
export async function createTestDatabase(serverUrl: string): Promise<TestDatabase> {
  const name = `aptura_test_${newId().replaceAll('-', '')}`;
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;

  const runOnServer = async (statement: string): Promise<void> => {
    const admin = postgres(serverUrl, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(statement);
    } finally {
      await admin.end();
    }
  };

  await runOnServer(`CREATE DATABASE "${name}"`);
  const drop = () => runOnServer(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);

  const db = createDb(url.toString(), { max: 1 });
  try {
    await runMigrations(db);
  } catch (error) {
    // The caller never gets a handle to drop it with.
    await db.$client.end();
    await drop();
    throw error;
  }
  await db.$client.end();

  return { url: url.toString(), drop };
}
