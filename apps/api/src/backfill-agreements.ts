import { loadEnv } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { backfillSeedAgreements } from '@aptura/db/seed';
import { assertDemoSeedAllowed } from './core/demo.js';

/**
 * One-off for the AWS demo, run like `demo-seed.js`: writes the project-terms
 * agreements a database seeded before the seed made them is missing (M3).
 * Repeat-safe; a second run adds 0. Refuses anywhere demo-seed refuses.
 */
let db: Db | undefined;
try {
  const env = loadEnv();
  assertDemoSeedAllowed(env);
  db = createDb(env.DATABASE_URL, { max: 1 });
  const { added } = await backfillSeedAgreements(db);
  console.info(JSON.stringify({ msg: 'agreements backfill finished', added }));
} catch {
  console.error('agreements backfill failed');
  process.exitCode = 1;
} finally {
  await db?.$client.end({ timeout: 5 }).catch(() => {
    process.exitCode = 1;
  });
}
