import { runMigrations } from '../migrate.js';
import { runDbCommand } from './run-command.js';

await runDbCommand('migrate', async (db) => {
  await runMigrations(db);
  return 'db:migrate: database is up to date';
});
