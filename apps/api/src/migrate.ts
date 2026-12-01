import { fileURLToPath } from 'node:url';
import { loadEnv } from '@aptura/config';
import { createDb, runMigrations, type Db } from '@aptura/db';

/** One-off deployment command. Locally use pnpm db:migrate. */
let db: Db | undefined;
let applied: number | undefined;
try {
  db = createDb(loadEnv().DATABASE_URL, { max: 1 });
  const result = await runMigrations(db, {
    migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
  });
  applied = result.length;
} catch {
  console.error('migration failed');
  process.exitCode = 1;
} finally {
  try {
    await db?.$client.end({ timeout: 5 });
  } catch {
    console.error('migration shutdown failed');
    process.exitCode = 1;
  }
}
if (applied !== undefined && process.exitCode !== 1) {
  console.info(JSON.stringify({ applied, msg: 'the database is up to date' }));
}
