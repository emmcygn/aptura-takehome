import migrations from '../../../packages/db/migrations/meta/_journal.json' with { type: 'json' };
import { createConnection } from 'node:net';
import { Writable } from 'node:stream';
import { createTRPCClient, httpBatchLink, TRPCClientError } from '@trpc/client';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger, portsLogger } from './core/logger.js';
import type { AppRouter } from './index.js';
import { createTestApp, insertAccount, TEST_PASSWORD, TestBrowser } from './testing/app.js';
import { useTestDatabase } from './testing/database.js';

const database = useTestDatabase();
const EXPERT_URL = 'https://experts.aptura.test';
const OPS_URL = 'https://ops.aptura.test';
const PRODUCTION = {
  NODE_ENV: 'production',
  EXPERT_APP_URL: EXPERT_URL,
  OPS_APP_URL: OPS_URL,
} as const;

afterEach(() => {
  vi.restoreAllMocks();
});

/** A logger that keeps what it writes. */
function capturingLogger() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  return { log: createLogger('api', destination), text: () => lines.join('') };
}

describe('health checks', () => {
  it('/healthz answers without the database or the queue', async () => {
    const target = createTestApp(database.db);
    vi.spyOn(target.deps.db, 'execute').mockRejectedValue(new Error('down'));
    vi.spyOn(target.deps.ports.queue, 'ping').mockRejectedValue(new Error('down'));

    expect((await target.app.inject('/healthz')).statusCode).toBe(200);
  });

  it('/readyz is 200 when the required database schema exists', async () => {
    const response = await createTestApp(database.db).app.inject('/readyz');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, checks: { database: true } });
  });

  it('requires every shipped migration even when all tables still exist', async () => {
    const { db } = database;
    const { app } = createTestApp(db);
    for (const { when } of migrations.entries) {
      const [row] = await db.execute<{ id: number; hash: string }>(sql`
        DELETE FROM drizzle.__drizzle_migrations WHERE created_at = ${when}::bigint
        RETURNING id, hash
      `);
      if (!row) throw new Error('Missing migration fixture');
      try {
        expect((await app.inject('/readyz')).statusCode).toBe(503);
      } finally {
        await db.execute(sql`
          INSERT INTO drizzle.__drizzle_migrations (id, hash, created_at)
          VALUES (${row.id}, ${row.hash}, ${when}::bigint)
        `);
      }
    }
    expect((await app.inject('/readyz')).statusCode).toBe(200);
  });

  it('/readyz ignores a stalled queue and reports database failure without details', async () => {
    const target = createTestApp(database.db);
    vi.spyOn(target.deps.ports.queue, 'ping').mockReturnValue(new Promise(() => undefined));
    const hanging = await target.app.inject('/readyz');
    vi.spyOn(target.deps.ports.queue, 'ping').mockResolvedValue();
    vi.spyOn(target.deps.db, 'execute').mockRejectedValue(new Error('password=hunter2'));
    const failing = await target.app.inject('/readyz');

    expect([hanging.statusCode, failing.statusCode]).toEqual([200, 503]);
    expect(hanging.json()).toEqual({ ok: true, checks: { database: true } });
    expect(failing.json()).toEqual({ ok: false, checks: { database: false } });
  });
});

describe('origin check', () => {
  const post = (env: Parameters<typeof createTestApp>[1], headers: Record<string, string>) =>
    createTestApp(database.db, env).app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signOut',
      headers: { 'content-type': 'application/json', ...headers },
      payload: '{}',
    });

  it.each([
    ['another site', { origin: 'https://evil.example' }],
    ['a look-alike', { origin: `${EXPERT_URL}.evil.example` }],
    ['an opaque origin', { origin: 'null' }],
    ['no origin at all', {}],
    ['the other app', { origin: OPS_URL }],
  ])('refuses a state-changing request from %s', async (_name, headers) => {
    const response = await post({ env: PRODUCTION }, {
      'x-aptura-edge': 'expert',
      ...headers,
    } as Record<string, string>);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: {
        reason: 'origin_not_allowed',
        message: expect.any(String) as string,
        requestId: response.headers['x-request-id'],
      },
    });
  });

  it('accepts each app on its own site', async () => {
    for (const [site, origin] of [
      ['expert', EXPERT_URL],
      ['ops', OPS_URL],
    ] as const) {
      const response = await post({ env: PRODUCTION }, { 'x-aptura-edge': site, origin });
      expect(response.statusCode).toBe(200);
    }
  });

  it('lets reads through, and no mutation can be sent as one', async () => {
    const { app } = createTestApp(database.db);

    expect((await app.inject('/api/trpc/auth.me')).statusCode).toBe(200);
    expect((await app.inject('/api/trpc/auth.signOut')).statusCode).toBe(405);
  });

  it('only skips routes that say they are called by servers', async () => {
    const { app } = createTestApp(database.db);
    app.post('/api/webhooks/vendor', { config: { calledByServers: true } }, () => ({ ok: true }));
    app.post('/api/other', () => ({ ok: true }));

    const status = async (url: string) => (await app.inject({ method: 'POST', url })).statusCode;
    expect(await status('/api/webhooks/vendor')).toBe(200);
    expect(await status('/api/other')).toBe(403);
  });
});

describe('every response', () => {
  it('has security headers and an id the caller cannot choose', async () => {
    const { app } = createTestApp(database.db, { env: PRODUCTION });
    for (const url of ['/healthz', '/api/trpc/auth.me', '/api/nothing', '/api/trpc/no.such']) {
      const { headers } = await app.inject({ url, headers: { 'x-request-id': 'chosen' } });

      expect(headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(headers).toMatchObject({
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'strict-transport-security': expect.stringContaining('max-age=') as string,
      });
      expect(headers).not.toHaveProperty('access-control-allow-origin');
      expect(headers).not.toHaveProperty('x-powered-by');
    }
  });

  it('refuses a body over 1 MiB', async () => {
    const { app, deps } = createTestApp(database.db);
    const response = await app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signIn',
      headers: { 'content-type': 'application/json', origin: deps.env.EXPERT_APP_URL },
      payload: JSON.stringify({ email: 'x'.repeat(1024 * 1024) }),
    });

    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ error: { reason: 'request_too_large' } });
  });

  it('refuses a batch of more than 20 calls', async () => {
    const { app } = createTestApp(database.db);
    const paths = Array<string>(21).fill('auth.me').join(',');

    const response = await app.inject(`/api/trpc/${paths}?batch=1&input=%7B%7D`);

    expect(response.statusCode).toBe(400);
  });
});

describe('errors', () => {
  it('never show internals, and can be found in the logs by request id', async () => {
    const { log, text } = capturingLogger();
    const target = createTestApp(database.db, { log });
    // Fails inside Drizzle, whose message holds the SQL and every parameter.
    vi.spyOn(target.deps.db, 'select').mockImplementation(() => {
      throw new Error('Failed query: select "password_hash" from "users" params: ada@x.test');
    });

    const result = await new TestBrowser(target).signIn('expert', 'ada@x.test');

    expect(result.status).toBe(500);
    expect(result.error).toMatchObject({
      message: 'Something went wrong. Please try again.',
      data: { code: 'INTERNAL_SERVER_ERROR', reason: 'internal_error', path: 'auth.signIn' },
    });
    expect(result.raw).not.toMatch(/select|password_hash|stack|\.ts/);
    expect(result.error?.data.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(text()).toContain(result.error?.data.requestId);
    expect(text()).not.toMatch(/Failed query|ada@x\.test/);
  });

  it('do not repeat what the client sent in an unknown path or broken JSON', async () => {
    const { app, deps } = createTestApp(database.db);
    const unknown = await app.inject('/api/trpc/hunter2');
    const broken = await app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signIn',
      headers: { 'content-type': 'application/json', origin: deps.env.EXPERT_APP_URL },
      payload: '{"password": hunter2}',
    });

    expect(unknown.statusCode).toBe(404);
    expect(broken.statusCode).toBe(400);
    expect(broken.body).not.toContain('hunter2');
    expect(unknown.json<{ error: { message: string } }>().error.message).not.toContain('hunter2');
  });

  it('reach the typed client with a reason to branch on', async () => {
    const { app, deps } = createTestApp(database.db);
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const client = createTRPCClient<AppRouter>({
        links: [
          httpBatchLink({
            url: `${url}/api/trpc`,
            headers: { 'x-aptura-app': 'expert', origin: deps.env.EXPERT_APP_URL },
          }),
        ],
      });

      const error: unknown = await client.auth.signIn
        .mutate({ email: 'nobody@example.test', password: 'wrong' })
        .catch((caught: unknown) => caught);

      expect(await client.auth.me.query()).toEqual({ user: null });
      expect(error).toBeInstanceOf(TRPCClientError);
      expect((error as TRPCClientError<AppRouter>).data?.reason).toBe('invalid_credentials');
    } finally {
      await app.close();
    }
  });
});

describe('logs', () => {
  it('hold no password, cookie, token, query string or signed URL', async () => {
    const { log, text } = capturingLogger();
    const target = createTestApp(database.db, { log });
    const expert = await insertAccount(database.db, 'expert');
    const browser = new TestBrowser(target);
    await browser.signIn('expert', expert.email, 'the-wrong-password');
    await browser.signIn('expert', expert.email);
    await browser.query('expert', 'fakeProviders.identity.get', { ref: 'ref-in-query' });
    const upload = await browser.mutate<{ url: string }>('expert', 'files.requestUpload', {
      purpose: 'cv',
      contentType: 'text/plain',
      bytes: 5,
    });

    const logged = text();
    expect(upload.data?.url).toContain('upload=');
    expect(logged).toContain('"path":"/api/trpc/:path"');
    for (const secret of [
      TEST_PASSWORD,
      'the-wrong-password',
      browser.cookies.get('aptura_session_expert') ?? 'no cookie was set',
      'ref-in-query',
      'upload=',
      expert.email,
      'argon2id',
    ]) {
      expect(logged).not.toContain(secret);
    }
    for (const line of logged.trim().split('\n')) {
      expect(JSON.parse(line)).toMatchObject({
        service: 'api',
        level: expect.any(String) as string,
        requestId: expect.any(String) as string,
      });
    }
  });

  it('keep the database code while omitting the stack and query data', async () => {
    const { log, text } = capturingLogger();
    const cvText = 'Ines Castillo, born in Seville';
    const error: unknown = await database.db
      .execute(sql`INSERT INTO users (id, email) VALUES (gen_random_uuid(), ${cvText})`)
      .catch((caught: unknown) => caught);

    log.error({ err: error }, 'it failed');

    expect(text()).toContain('"sqlState":"23');
    expect(text()).not.toMatch(/Ines|Castillo|Seville|INSERT/);
  });

  // Swarm M6: every 500 logged only {"name":"Error"}, so none could be traced.
  it('keep the class, a redacted message and the stack frames, under the request ID', () => {
    const { log, text } = capturingLogger();
    class BlobPutRejectedError extends Error {}
    const cause = new BlobPutRejectedError(
      'Put of "cv/Ines Castillo.pdf" for ines@example.com failed at https://s3.test/x?sig=abc +44 7700 900123',
    );
    class ProviderError extends Error {}
    log.error(
      { err: new ProviderError('provider failed', { cause }), requestId: 'req-1' },
      'failed',
    );
    const line = JSON.parse(text().trim()) as {
      requestId: string;
      err: { message: string; stack: string[]; cause: { type: string; message: string } };
    };
    expect(line.requestId).toBe('req-1');
    expect(line.err.message).toBe('provider failed');
    expect(line.err.stack[0]).toMatch(/^at .*server\.test\.ts:\d+:\d+\)?$/);
    expect(line.err.cause.type).toBe('BlobPutRejectedError');
    expect(line.err.cause.message).toBe('Put of [quoted] for [email] failed at [url] [number]');
    expect(text()).not.toMatch(/Ines|Castillo|ines@|sig=abc|7700/);
  });

  it('leave out messages, secret fields and what port adapters add', () => {
    const { log, text } = capturingLogger();
    const parseError = (() => {
      try {
        return JSON.parse('Ines Castillo CV') as unknown;
      } catch (error) {
        return error;
      }
    })();
    log.error({ err: parseError, password: 'hunter2', user: { token: 'abc123' } }, 'failed');
    log.error(
      { err: Object.assign(new Error('multi\n    at Ines Castillo'), { code: 'Ines Castillo' }) },
      'failed',
    );
    portsLogger(log).error('queue: failed', {
      name: 'profile.parse',
      error: 'GET https://s3.test/cv?X-Amz-Signature=deadbeef',
    });

    expect(text()).not.toMatch(/Ines|Castillo|hunter2|abc123|deadbeef/);
    expect(text()).toContain('"name":"SyntaxError"');
    expect(text()).toContain('"job":"profile.parse"');
  });
});

it('omits canaries from socket HTTP parser, router, and input errors and from every captured log', async () => {
  const { log, text } = capturingLogger();
  const { app, deps } = createTestApp(database.db, { log });
  const url = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
  const marker = 'private-http-canary-31cb';
  try {
    const unknown = await fetch(new URL('/api/trpc/' + marker, url));
    const invalidUrl = await fetch(new URL('/api/trpc/' + marker + '%ZZ', url));
    const invalidField = await fetch(new URL('/api/trpc/auth.signIn', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: deps.env.EXPERT_APP_URL },
      body: JSON.stringify({ email: 'test@example.test', password: 'test', [marker]: true }),
    });
    const malformed = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: url.hostname, port: Number(url.port) });
      let response = '';
      socket.once('connect', () => {
        socket.write(`GET / HTTP/1.1\r\nHost: localhost\r\n[${marker}]: yes\r\n\r\n`);
      });
      socket.setTimeout(2_000, () => socket.destroy(new Error('HTTP parser did not respond')));
      socket.on('data', (chunk: Buffer) => {
        response += chunk.toString();
      });
      socket.once('error', reject);
      socket.once('close', () => resolve(response));
    });

    expect([unknown.status, invalidUrl.status, invalidField.status]).toEqual([404, 400, 400]);
    expect(malformed).toMatch(/^HTTP\/1\.1 400 /);
    expect(malformed).toContain('x-request-id:');
    expect(malformed).toContain('cache-control: no-store');
    const bodies = await Promise.all(
      [unknown, invalidUrl, invalidField].map((response) => response.text()),
    );
    expect([...bodies, malformed, text()].join('')).not.toContain(marker);
  } finally {
    await app.close();
  }
});
