import { loadEnv } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { assertScaleSeedAllowed, parseCount, scaleCounts, seedScale } from './scale-seed-data.js';

/**
 * `pnpm db:seed:scale --count 500`: adds made-up experts and prospects on top
 * of the core seed. Local databases and the approved AWS demo only; it refuses
 * any other production. Repeat-safe, never deletes, and never calls Claude.
 */
let db: Db | undefined;
try {
  const count = parseCount(process.argv.slice(2));
  const env = loadEnv();
  assertScaleSeedAllowed(env);
  db = createDb(env.DATABASE_URL, { max: 1 });
  const summary = await seedScale(db, { count });
  console.info(
    JSON.stringify({ msg: 'scale seed finished', ...summary, totals: await scaleCounts(db) }),
  );
} catch (error) {
  const cause =
    error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
  console.error(
    `scale seed failed: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}${cause}`,
  );
  process.exitCode = 1;
} finally {
  await db?.$client.end({ timeout: 5 }).catch(() => {
    process.exitCode = 1;
  });
}
