import { loadEnv } from '@aptura/config';
import { createDb } from '../client.js';
import { runMigrations } from '../migrate.js';
import { seed } from '../seed.js';
import { wipeDatabase } from '../wipe.js';

const env = loadEnv();
if (env.NODE_ENV === 'production') {
  throw new Error('db:reset refuses to run when NODE_ENV=production');
}

const db = createDb(env.DATABASE_URL, { max: 1 });
try {
  await wipeDatabase(db);
  await runMigrations(db);
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  console.log(
    `db:reset: wiped, migrated and seeded (${summary.opsUsers} ops users, ${summary.experts} experts, ` +
      `${summary.projects} projects, ${summary.jobs} jobs, ${summary.assessments} assessments, ` +
      `${summary.applications} applications)`,
  );
} finally {
  await db.$client.end();
}
