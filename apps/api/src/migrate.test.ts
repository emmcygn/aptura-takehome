import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// Loading the source alone can take over 5 seconds on a busy machine.
const PROGRAM_TIMEOUT_MS = 20_000;
const canary = 'private-migration-canary';
const env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unit:test@localhost/unit',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'unit-test',
  SQS_QUEUE_URL: 'https://queue.example.test',
  SMTP_URL: 'smtp://mail.example.test',
  EMAIL_FROM: 'test@example.test',
  API_URL: 'https://api.example.test',
  EXPERT_APP_URL: 'https://expert.example.test',
  OPS_APP_URL: 'https://ops.example.test',
  SESSION_SECRET: 'unit-test-only-value-000000000000000',
  SEED_PASSWORD: 'unit-testing-only',
};

function migrate(variables = env, dependency?: string) {
  const loader =
    dependency === undefined
      ? []
      : [
          '--import',
          `data:text/javascript,${encodeURIComponent(
            `import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@aptura/db' && context.parentURL?.endsWith('/src/migrate.ts')) {
            return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(dependency)}`)}, shortCircuit: true };
          }
          return nextResolve(specifier, context);
        }
      });`,
          )}`,
        ];
  return spawnSync(process.execPath, ['--import', 'tsx', ...loader, 'src/migrate.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: variables,
    encoding: 'utf8',
    timeout: PROGRAM_TIMEOUT_MS,
  });
}

it('reports invalid driver setup without printing the rejected setting', () => {
  const result = migrate({ ...env, DATABASE_URL: `${env.DATABASE_URL}?channel_binding=${canary}` });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('migration failed\n');
});

it.each([false, true])(
  'reports rejected close without printing either error, with migration failure=%s',
  (migrationFails) => {
    const result = migrate(
      env,
      `
      export function createDb() {
        return { $client: { end: async () => { throw new Error('${canary}-close'); } } };
      }
      export async function runMigrations() {
        if (${migrationFails}) throw new Error('${canary}-connection');
        return [];
      }
    `,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      (migrationFails ? 'migration failed\n' : '') + 'migration shutdown failed\n',
    );
    expect(result.stdout).toBe('');
  },
);

it.each(['migrate', 'seed', 'reset'] as const)(
  'sanitizes driver setup in the local %s command',
  (command) => {
    const entry =
      command === 'reset'
        ? new URL('./reset.ts', import.meta.url)
        : new URL(`../../../packages/db/src/cli/${command}.ts`, import.meta.url);
    const cwd = command === 'reset' ? '../' : '../../../packages/db/';
    const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(entry)], {
      cwd: fileURLToPath(new URL(cwd, import.meta.url)),
      env: { ...env, DATABASE_URL: `${env.DATABASE_URL}?channel_binding=${canary}` },
      encoding: 'utf8',
      timeout: PROGRAM_TIMEOUT_MS,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`db:${command}: command failed\n`);
  },
);

it('refuses reset in production before connecting or materializing demo data', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/reset.ts'], {
    env: {
      ...env,
      NODE_ENV: 'production',
      LLM_PROVIDER: 'unconfigured',
      EMBEDDING_PROVIDER: 'unconfigured',
      IDENTITY_PROVIDER: 'unconfigured',
      ESIGN_PROVIDER: 'unconfigured',
      TRANSCRIPTION_PROVIDER: 'unconfigured',
    },
    encoding: 'utf8',
    timeout: PROGRAM_TIMEOUT_MS,
  });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('db:reset refuses to run when NODE_ENV=production\n');
});
