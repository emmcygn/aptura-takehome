import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export type EnvSource = Record<string, string | undefined>;

/** The repository root, where `.env` and `.env.example` live. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * The variables to parse. In development (`NODE_ENV` unset or `development`)
 * that is `.env`, or `.env.example` when there is no `.env`, underneath
 * `environment`: a variable that is already set always wins. Production and
 * test read no file. `environment` itself is not changed.
 *
 * A host without `NODE_ENV` and without these files (a container image, say)
 * ends up with no `NODE_ENV`, which `loadEnv` rejects.
 */
export function resolveEnvSource(environment: EnvSource, root: string = REPO_ROOT): EnvSource {
  const nodeEnv = environment.NODE_ENV;
  if (nodeEnv !== undefined && nodeEnv !== 'development') return { ...environment };

  const path = ['.env', '.env.example'].map((name) => join(root, name)).find(existsSync);
  if (path === undefined) return { ...environment };

  let fromFile: EnvSource;
  try {
    fromFile = parseEnv(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Could not read the development environment file.');
  }
  if (fromFile.NODE_ENV === 'production') {
    throw new Error(
      'The development environment file sets NODE_ENV=production. Production reads no env file: ' +
        'set NODE_ENV=production in the real environment instead.',
    );
  }
  const merged = { ...fromFile, ...environment };
  return nodeEnv === undefined ? { ...merged, NODE_ENV: fromFile.NODE_ENV } : merged;
}
