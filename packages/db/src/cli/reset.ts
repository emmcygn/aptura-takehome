import type { Env } from '@aptura/config';
import type { Db } from '../client.js';
import { runMigrations } from '../migrate.js';
import { seed } from '../seed.js';
import { wipeDatabase } from '../wipe.js';
import { runDbCommand } from './run-command.js';

export async function runLocalReset(
  db: Db,
  env: Env,
  afterCoreSeed: (db: Db, env: Env) => Promise<void>,
): Promise<string> {
  if (env.NODE_ENV === 'production') throw new Error('Reset is disabled in production');
  await wipeDatabase(db);
  await runMigrations(db);
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  await afterCoreSeed(db, env);
  return (
    `db:reset: wiped, migrated and seeded (${summary.opsUsers} ops users, ${summary.experts} experts, ` +
    `${summary.projects} projects, ${summary.jobs} jobs, ${summary.applications} applications)`
  );
}

/** Run the local reset and its application-owned materialization before reporting success. */
export async function runReset(
  afterCoreSeed: (db: Db, env: Env) => Promise<void>,
  validateHooks?: () => void,
): Promise<void> {
  try {
    validateHooks?.();
  } catch {
    console.error('db:reset: invalid module hook configuration');
    process.exitCode = 1;
    return;
  }
  return runDbCommand('reset', (db, env) =>
    runLocalReset(db, env, async () => {
      try {
        await afterCoreSeed(db, env);
      } catch {
        console.error('db:reset: demo materialization or a module seed hook failed');
        throw new Error('Demo reset failed');
      }
    }),
  );
}
