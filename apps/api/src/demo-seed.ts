import { loadEnv } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { S3BlobStore } from '@aptura/ports';
import { assertDemoSeedAllowed } from './core/demo.js';
import { materializeLocalDemo } from './core/demo-materialize.js';
import { validateModuleHooks } from './core/module-hooks.js';

/**
 * One-time seed for the short AWS demo's own new database. It refuses anywhere
 * else. Seeding is repeat-safe, and this never wipes or resets anything.
 */
let db: Db | undefined;
try {
  const env = loadEnv();
  assertDemoSeedAllowed(env);
  validateModuleHooks();
  db = createDb(env.DATABASE_URL, { max: 1 });
  const summary = await seed(db, { password: env.SEED_PASSWORD });
  await materializeLocalDemo(db, env, () => new S3BlobStore(env));
  console.info(JSON.stringify({ msg: 'demo seed finished', seeded: summary.seeded }));
} catch {
  console.error('demo seed failed');
  process.exitCode = 1;
} finally {
  await db?.$client.end({ timeout: 5 }).catch(() => {
    process.exitCode = 1;
  });
}
