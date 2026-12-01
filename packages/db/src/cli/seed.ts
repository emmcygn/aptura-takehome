import { seed } from '../seed.js';
import { runDbCommand } from './run-command.js';

await runDbCommand('seed', async (db, env) => {
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  return summary.seeded
    ? `db:seed: created ${summary.opsUsers} ops users, ${summary.experts} experts, ` +
        `${summary.projects} projects, ${summary.jobs} jobs, ${summary.assessments} assessments, ` +
        `${summary.contractTemplates} contract template, ${summary.applications} applications`
    : 'db:seed: seed data already present, nothing to do';
});
