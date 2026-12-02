import { loadEnv, type Env } from '@aptura/config';
import { createDb, type Db } from '../client.js';

export async function runDbCommand(
  command: 'migrate' | 'seed' | 'reset' | 'backfill:agreements',
  run: (db: Db, env: Env) => Promise<string>,
): Promise<void> {
  let db: Db | undefined;
  let report: string | undefined;
  try {
    const env = loadEnv();
    if (command !== 'migrate' && env.NODE_ENV === 'production') {
      console.error(`db:${command} refuses to run when NODE_ENV=production`);
      process.exitCode = 1;
      return;
    }
    db = createDb(env.DATABASE_URL, { max: 1 });
    report = await run(db, env);
  } catch {
    console.error(`db:${command}: command failed`);
    process.exitCode = 1;
  } finally {
    try {
      await db?.$client.end({ timeout: 5 });
    } catch {
      console.error(`db:${command}: shutdown failed`);
      process.exitCode = 1;
    }
  }
  if (report !== undefined && process.exitCode !== 1) console.log(report);
}
