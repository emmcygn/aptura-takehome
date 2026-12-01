import type { Env } from '@aptura/config';
import type { Db } from '../client.js';
import { runMigrations } from '../migrate.js';
import { seed } from '../seed.js';
import { wipeDatabase } from '../wipe.js';
import { runDbCommand } from './run-command.js';

/** Run the local reset and its application-owned materialization before reporting success. */
export function runReset(afterCoreSeed: (db: Db, env: Env) => Promise<void>): Promise<void> {
  return runDbCommand('reset', async (db, env) => {
    await wipeDatabase(db);
    await runMigrations(db);
    const summary = await seed(db, { password: env.SEED_PASSWORD });
    await afterCoreSeed(db, env);
    return (
      `db:reset: wiped, migrated and seeded (${summary.opsUsers} ops users, ${summary.experts} experts, ` +
      `${summary.projects} projects, ${summary.jobs} jobs, ${summary.applications} applications)`
    );
  });
}
