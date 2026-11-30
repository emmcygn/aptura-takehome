import { loadEnv } from '@aptura/config';
import { createDb } from '../client.js';
import { seed } from '../seed.js';

const env = loadEnv();
if (env.NODE_ENV === 'production') {
  throw new Error('db:seed refuses to run when NODE_ENV=production');
}

const db = createDb(env.DATABASE_URL, { max: 1 });
try {
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  console.log(
    summary.seeded
      ? `db:seed: created ${summary.opsUsers} ops users, ${summary.experts} experts, ` +
          `${summary.projects} projects, ${summary.jobs} jobs, ${summary.assessments} assessments, ` +
          `${summary.contractTemplates} contract template, ${summary.applications} applications`
      : 'db:seed: seed data already present, nothing to do',
  );
} finally {
  await db.$client.end();
}
