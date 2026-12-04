import { loadEnv } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { seedFinalDemo } from '@aptura/db/seed';
import { assertScaleSeedAllowed } from './scale-seed-data.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--reset')) {
  console.error('usage: final-demo-seed [--reset]');
  process.exitCode = 2;
} else {
  let db: Db | undefined;
  try {
    const env = loadEnv();
    assertScaleSeedAllowed(env);
    db = createDb(env.DATABASE_URL, { max: 1 });
    const result = await db.transaction((tx) =>
      seedFinalDemo(tx, { now: new Date(), reset: args.includes('--reset') }),
    );
    console.info(
      JSON.stringify({
        msg: 'final demo seed finished',
        reset: args.includes('--reset'),
        ...result,
      }),
    );
  } catch (error) {
    console.error(
      `final demo seed failed: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`,
    );
    process.exitCode = 1;
  } finally {
    await db?.$client.end({ timeout: 5 }).catch(() => {
      process.exitCode = 1;
    });
  }
}
