import { loadEnv } from '@aptura/config';
import { createDb } from '../client.js';
import { runMigrations } from '../migrate.js';

const env = loadEnv();
const db = createDb(env.DATABASE_URL, { max: 1 });
try {
  await runMigrations(db);
  console.log('db:migrate: database is up to date');
} finally {
  await db.$client.end();
}
