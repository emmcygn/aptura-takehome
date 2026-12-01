import { runMigrations } from '../migrate.js';
import { seed } from '../seed.js';
import { wipeDatabase } from '../wipe.js';
import { runDbCommand } from './run-command.js';

await runDbCommand('reset', async (db, env) => {
  await wipeDatabase(db);
  await runMigrations(db);
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  return (
    `db:reset: wiped, migrated and seeded (${summary.opsUsers} ops users, ${summary.experts} experts, ` +
    `${summary.projects} projects, ${summary.jobs} jobs, ${summary.applications} applications)`
  );
});
