import type { TestProject } from 'vitest/node';
import { loadTestEnv } from './env.js';
import { createTestDatabase } from './test-database.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** One migrated database for the whole test run, dropped afterwards. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  project.provide('databaseUrl', database.url);
  return () => database.drop();
}
