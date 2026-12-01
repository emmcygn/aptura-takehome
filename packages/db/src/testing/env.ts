import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadEnv, type Env } from '@aptura/config';

const exampleFile = new URL('../../../../.env.example', import.meta.url);
const localFile = new URL('../../../../.env', import.meta.url);

/**
 * Environment for tests: `.env.example`, overridden by `.env` when present.
 * Reads the files rather than the process environment so tests behave the
 * same in every shell.
 */
export function loadTestEnv(): Env {
  const example = parseEnv(readFileSync(exampleFile, 'utf8'));
  const local = existsSync(localFile) ? parseEnv(readFileSync(localFile, 'utf8')) : {};
  return loadEnv({ ...example, ...local });
}
