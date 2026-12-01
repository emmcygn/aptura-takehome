import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTestEnv } from '@aptura/db/testing';
import { sql } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { insertAccount, TEST_PASSWORD } from './testing/app.js';
import { useTestDatabase } from './testing/database.js';

const database = useTestDatabase();

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

it('finishes the request in progress on SIGTERM, refuses new ones and exits with 0', async () => {
  const env = loadTestEnv();
  const url = `http://localhost:${await freePort()}`;
  const expert = await insertAccount(database.db, 'expert');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      PATH: dirname(process.execPath),
      ...Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      NODE_ENV: 'test',
      DATABASE_URL: database.url,
      API_URL: url,
    },
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  try {
    await vi.waitFor(() => expect(output).toContain('api listening'), { timeout: 20_000 });
    expect((await fetch(`${url}/healthz`)).status).toBe(200);

    // Holds up the sign-in: it has to wait for this lock to add a session.
    let signIn: Promise<Response> | undefined;
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE sessions IN ACCESS EXCLUSIVE MODE`);
      signIn = fetch(`${url}/api/trpc/auth.signIn`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aptura-app': 'expert',
          origin: env.EXPERT_APP_URL,
        },
        body: JSON.stringify({ email: expert.email, password: TEST_PASSWORD }),
      });
      await vi.waitFor(
        async () => {
          const waiting = await tx.execute(
            sql`SELECT 1 FROM pg_locks WHERE relation = 'sessions'::regclass AND NOT granted`,
          );
          expect(waiting.length).toBeGreaterThan(0);
        },
        { timeout: 10_000 },
      );
      child.kill('SIGTERM');
      await vi.waitFor(() => expect(output).toContain('shutting down'), { timeout: 5_000 });
      // 503 on a connection that was already open; new ones are refused.
      const answer = await fetch(`${url}/healthz`).then(
        (response) => response.status,
        () => 'connection refused',
      );
      expect([503, 'connection refused']).toContain(answer);
    });

    expect((await signIn)?.status).toBe(200);
    expect(await exited).toBe(0);
    expect(output).toContain('"msg":"shut down"');
    expect(output).not.toContain(TEST_PASSWORD);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
});

it('exits without listening when the database migration history is unavailable', async () => {
  const env = loadTestEnv();
  const url = `http://localhost:${await freePort()}`;
  await database.db.execute(sql`
    ALTER TABLE drizzle.__drizzle_migrations RENAME TO unavailable_migration_history
  `);
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        PATH: dirname(process.execPath),
        ...Object.fromEntries(
          Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        NODE_ENV: 'test',
        DATABASE_URL: database.url,
        API_URL: url,
      },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const stop = setTimeout(() => child.kill('SIGKILL'), 12_000);
    try {
      expect(await closed).toBe(1);
      expect(output).toContain('database unreachable or required schema migrations missing');
      expect(output).not.toContain('api listening');
      expect(output).not.toContain(database.url);
    } finally {
      clearTimeout(stop);
    }
  } finally {
    await database.db.execute(sql`
      ALTER TABLE drizzle.unavailable_migration_history RENAME TO __drizzle_migrations
    `);
  }
}, 15_000);
