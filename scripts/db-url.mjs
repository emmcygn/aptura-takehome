// Prints the database URL that `pnpm db:reset` would use, password hidden.
import { resolveEnvSource } from '../packages/config/src/env-files.ts';

const url = resolveEnvSource(process.env).DATABASE_URL;
if (!url) {
  console.log('DATABASE_URL is not set.');
} else {
  const parsed = new URL(url);
  if (parsed.password) parsed.password = '***';
  console.log(parsed.toString());
}
