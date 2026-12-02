import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { Writable } from 'node:stream';
import { loadEnv } from '@aptura/config';
import { createDb, newId } from '@aptura/db';
import { afterAll, expect, it, vi } from 'vitest';
import { buildJobHandlers } from './job-handlers.js';
import { defineHandlers } from './core/jobs/handler.js';
import { checkReadiness } from './core/http/readiness.js';

import { createLogger } from './core/logger.js';
import { createDeps } from './deps.js';
import { buildServer } from './server.js';

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://test:test@localhost:5433/test',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'test-bucket',
  SQS_QUEUE_URL: 'http://localhost:9324/test',
  SMTP_URL: 'smtp://localhost:1025',
  EMAIL_FROM: 'test@example.test',
  API_URL: 'http://localhost:4000',
  EXPERT_APP_URL: 'http://localhost:5173',
  OPS_APP_URL: 'http://localhost:5174',
  SESSION_SECRET: 'test session secret at least 32 characters',
  SEED_PASSWORD: 'test seed password',
});
let logs = '';
const log = createLogger(
  'api',
  new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logs += chunk.toString();
      callback();
    },
  }),
);
const deps = createDeps('api', env);
const db = createDb(env.DATABASE_URL);
const execute = vi.spyOn(db, 'execute').mockImplementation(() => {
  throw new Error('unexpected database access');
});
const app = buildServer({ ...deps, db, log });
const headers = { origin: env.EXPERT_APP_URL, 'x-aptura-app': 'expert' };

afterAll(async () => {
  await app.close();
  await db.$client.end();
  await deps.db.$client.end();
});

it('keeps caller text out of HTTP errors and request logs, including router errors', async () => {
  const marker = 'marker-private-7a9c';
  const unknown = await app.inject('/api/trpc/' + marker);
  const unmatched = await app.inject({
    url: '/api/missing/' + marker,
    headers: { 'request-id': marker },
  });
  const malformed = await app.inject('/api/trpc/' + marker + '%ZZ');
  const invalid = await app.inject({
    method: 'POST',
    url: '/api/trpc/auth.signIn',
    headers,
    payload: { email: 'test@example.test', password: 'test', [marker]: true },
  });
  expect([unknown.statusCode, malformed.statusCode, invalid.statusCode]).toEqual([404, 400, 400]);
  expect(malformed.headers['x-request-id']).toBeTruthy();
  expect(malformed.headers['cache-control']).toBe('no-store');
  expect([unknown.body, unmatched.body, malformed.body, invalid.body, logs].join('')).not.toContain(
    marker,
  );
});

it('drops forged stack frames and caller-selected error metadata', () => {
  const marker = 'marker-forged-7a9c';
  log.error(
    {
      err: new Error('outer', {
        cause: Object.assign(new Error('line\n    at ' + marker + ' (x.ts:1:1)'), {
          name: marker,
          code: marker,
        }),
      }),
    },
    'test error',
  );
  expect(logs).not.toContain(marker);
});

it('refuses streamed and multi-procedure session mutations before executing them', async () => {
  for (const [path, accept] of [
    ['auth.signOut?batch=1', 'application/jsonl'],
    ['auth.signIn,auth.signOut?batch=1', 'application/json'],
  ] as const) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/trpc/' + path,
      headers: { ...headers, 'trpc-accept': accept },
      payload: { 0: { email: 'test@example.test', password: 'test' }, 1: {} },
    });
    expect(response.statusCode).toBe(400);
    expect(response.headers['set-cookie']).toBeUndefined();
  }
  expect(execute).not.toHaveBeenCalled();
});

it.each(['multipart/form-data; boundary=test', 'application/octet-stream'])(
  'refuses unsupported tRPC bodies before parsing %s',
  async (contentType) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signIn',
      headers: { ...headers, 'content-type': contentType },
      payload: 'x'.repeat(1024 * 1024 + 1),
    });
    expect(response.statusCode).toBe(413);
    expect(response.headers.connection).toBe('close');
  },
);

it('reports the database separately when readiness cannot reach the schema', async () => {
  const ping = vi.spyOn(deps.ports.queue, 'ping').mockRejectedValue(new Error('private queue'));
  const ready = await app.inject('/readyz');
  expect(ready.statusCode).toBe(503);
  expect(ready.json()).toEqual({ ok: false, checks: { database: false } });
  expect(ping).not.toHaveBeenCalled();
  expect((await app.inject('/healthz')).statusCode).toBe(200);
  ping.mockRestore();
});

it('closes an oversized chunked JSON request before procedure execution', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/trpc/auth.signIn',
    headers: { ...headers, 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    payload: Readable.from(['{"password":"', 'x'.repeat(1024 * 1024), '"}']),
  });
  expect(response.statusCode).toBe(413);
  expect(response.headers.connection).toBe('close');
});

const testedProviders = [
  'LLM_PROVIDER',
  'EMBEDDING_PROVIDER',
  'TRANSCRIPTION_PROVIDER',
  'IDENTITY_PROVIDER',
  'ESIGN_PROVIDER',
] as const;
const providerRegistration = `
  import { registerProviderStandIns } from ${JSON.stringify(new URL('./testing/provider-stand-ins.ts', import.meta.url).href)};
  registerProviderStandIns('startup-stand-in');
`;

it.each(
  (['api', 'worker'] as const).flatMap((service) =>
    testedProviders.map(
      (setting) =>
        [
          service,
          setting,
          setting === 'IDENTITY_PROVIDER' ? 'private-provider-9b6e' : 'fake',
        ] as const,
    ),
  ),
)(
  '%s logs the setting and exits before serving when %s is invalid',
  async (service, setting, selected) => {
    const result = await new Promise<{ code: number | string | null | undefined; output: string }>(
      (resolve) => {
        execFile(
          process.execPath,
          [
            '--import',
            'tsx',
            '--import',
            `data:text/javascript,${encodeURIComponent(providerRegistration)}`,
            'src/main.ts',
          ],
          {
            cwd: new URL(`../../${service}/`, import.meta.url),
            env: {
              ...Object.fromEntries(
                Object.entries(env).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              ),
              NODE_ENV: 'production',
              ...Object.fromEntries(
                testedProviders.map((setting) => [setting, 'startup-stand-in']),
              ),
              [setting]: selected,
            },
            // Loading the source alone can take over 5 seconds on a busy machine.
            timeout: 20_000,
          },
          (error, stdout, stderr) => resolve({ code: error?.code, output: stdout + stderr }),
        );
      },
    );
    expect(result.code).toBe(1);
    expect(result.output.trim()).toBe(
      `${service} startup failed: Dependency initialization failed for ${setting}`,
    );
  },
);

it('rejects an invalid job before delivery tracking or handler execution, with a fixed label', async () => {
  const dispatch = vi.fn(() => Promise.resolve());
  const transaction = vi.spyOn(db, 'transaction');
  const handlers = buildJobHandlers({ ...deps, db, log }, [
    defineHandlers({
      'notification.dispatch': dispatch,
      'profile.parse': () => Promise.resolve(),
      'step.completed': () => Promise.resolve(),
      'assessment.mark_attempt': () => Promise.resolve(),
      'pipeline.reconcile_attempt': () => Promise.resolve(),
      'pipeline.cleanup_provider': () => Promise.resolve(),
      'outreach.resolve_identities': () => Promise.resolve(),
      'outreach.deliver_email': () => Promise.resolve(),
      'outreach.import_intake_record': () => Promise.resolve(),
      'outreach.sequence_tick': () => Promise.resolve(),
      'outreach.send_sequence_step': () => Promise.resolve(),
      'outreach.send_template_test': () => Promise.resolve(),
      'email.send': () => Promise.resolve(),
      'payouts.send_payout': () => Promise.resolve(),
      'payouts.check_payout': () => Promise.resolve(),
      'payouts.bulk_pay': () => Promise.resolve(),
      'quality.recompute_review': () => Promise.resolve(),
    }),
  ]);
  const handle = handlers['notification.dispatch'];
  if (handle === undefined) throw new Error('missing notification handler');
  const marker = 'private-job-payload-9b6e';
  try {
    const result = handle({ eventId: marker }, { jobId: newId(), messageId: newId(), attempt: 1 });
    await expect(result).rejects.toThrow(/^job failed: InvalidPayloadError$/);
    await expect(result).rejects.toHaveProperty('cause', { name: 'InvalidPayloadError' });
    expect(logs).toContain('InvalidPayloadError');
    expect(logs).not.toContain(marker);
    expect(transaction).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    transaction.mockRestore();
  }
});

it('bounds stalled readiness and shares one in-flight probe until it settles', async () => {
  let fail: (error: Error) => void = () => undefined;
  const blocked = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  execute.mockClear().mockReturnValueOnce(blocked as unknown as ReturnType<typeof db.execute>);
  const depsWithStub = { ...deps, db, log };
  const result = await Promise.all([
    checkReadiness(depsWithStub, 5),
    checkReadiness(depsWithStub, 5),
  ]);
  expect(result.map(({ ready }) => ready)).toEqual([false, false]);
  expect(execute).toHaveBeenCalledTimes(1);
  fail(new Error('stalled probe finished'));
  await blocked.catch(() => undefined);
  await checkReadiness(depsWithStub, 10);
});

it('returns a typed 503 on a database connection failure before starting a transaction', async () => {
  const marker = 'private-db-host-2fe2';
  const transaction = vi
    .spyOn(db, 'transaction')
    .mockRejectedValueOnce(Object.assign(new Error(marker), { code: 'CONNECT_TIMEOUT' }));
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/trpc/auth.signIn',
      headers,
      payload: { email: 'test@example.test', password: 'test' },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: {
        data: { reason: 'database_unavailable', requestId: response.headers['x-request-id'] },
      },
    });
    expect(response.body + logs).not.toContain(marker);
    expect((await app.inject('/healthz')).statusCode).toBe(200);
  } finally {
    transaction.mockRestore();
  }
});

it('does not start a handler or write delivery completion after the delivery deadline', async () => {
  vi.useFakeTimers();
  let reply!: (canDeliver: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    reply = resolve;
  });
  const transaction = vi.spyOn(db, 'transaction').mockReturnValueOnce(pending);
  const update = vi.spyOn(db, 'update').mockImplementation(() => {
    throw new Error('delivery completion attempted');
  });
  const dispatch = vi.fn(async () => {});
  const stalled = vi.fn();
  const handlers = buildJobHandlers(
    { ...deps, db, log },
    [
      defineHandlers({
        'notification.dispatch': dispatch,
        'profile.parse': () => Promise.resolve(),
        'step.completed': () => Promise.resolve(),
        'assessment.mark_attempt': () => Promise.resolve(),
        'pipeline.reconcile_attempt': () => Promise.resolve(),
        'pipeline.cleanup_provider': () => Promise.resolve(),
        'outreach.resolve_identities': () => Promise.resolve(),
        'outreach.deliver_email': () => Promise.resolve(),
        'outreach.import_intake_record': () => Promise.resolve(),
        'outreach.sequence_tick': () => Promise.resolve(),
        'outreach.send_sequence_step': () => Promise.resolve(),
        'outreach.send_template_test': () => Promise.resolve(),
        'email.send': () => Promise.resolve(),
        'payouts.send_payout': () => Promise.resolve(),
        'payouts.check_payout': () => Promise.resolve(),
        'payouts.bulk_pay': () => Promise.resolve(),
        'quality.recompute_review': () => Promise.resolve(),
      }),
    ],
    stalled,
  );
  try {
    const handle = handlers['notification.dispatch']!;
    const result = handle(
      { eventId: newId() },
      { jobId: newId(), messageId: newId(), attempt: 1 },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(transaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toHaveProperty('name', 'WorkerDeadlineError');
    expect(stalled).toHaveBeenCalledTimes(1);
    reply(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    reply(false);
    transaction.mockRestore();
    update.mockRestore();
    vi.useRealTimers();
  }
});
