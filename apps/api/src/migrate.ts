import { fileURLToPath } from 'node:url';
import { createDb, runMigrations } from '@aptura/db';
import { createLogger } from './core/logger.js';
import { loadEnvOrExit } from './core/run-process.js';

/*
 * Applies the database migrations and exits. Built into the API image so that
 * a deployment can run it as a one-off task before it starts the new version
 * ("Running migrations on AWS" in docs/data-model.md). Locally use
 * `pnpm db:migrate`.
 */
const env = loadEnvOrExit();
const log = createLogger('api');
const db = createDb(env.DATABASE_URL, { max: 1 });
try {
  const applied = await runMigrations(db, {
    // `dist/migrate.js` and `dist/migrations/` in the image.
    migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
  });
  log.info({ applied: applied.length }, 'the database is up to date');
} catch (error) {
  log.fatal({ err: error }, 'migration failed');
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
