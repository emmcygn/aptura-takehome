import type { Env } from '@aptura/config';
import { users, type Db, type UserRole } from '@aptura/db';
import { loadTestEnv } from '@aptura/db/testing';
import {
  buildContainer,
  FakeEmbedding,
  FakeESign,
  FakeIdentity,
  FakeLlm,
  FakeTranscription,
  MemoryBlobStore,
  MemoryEmail,
  MemoryQueue,
  type BlobStore,
  type Ports,
} from '@aptura/ports';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../deps.js';
import { hashPassword } from '../core/auth/passwords.js';
import { PgFakeStateStore } from '../core/fake-providers/store.js';
import type { Site } from '../core/http/site.js';
import { PgDedupeStore } from '../core/jobs/dedupe-store.js';
import type { AppLogger } from '../core/logger.js';
import type { ApiErrorData } from '../errors.js';
import { createSeams } from '../seams.js';
import { buildServer } from '../server.js';
import { insertUser } from './database.js';
import { registerProviderStandIns } from './provider-stand-ins.js';
import { silentLogger } from './logger.js';

export const TEST_PASSWORD = 'correct horse battery staple';

/** Ports in memory, except the state that processes share, which is in Postgres. */
export function createTestPorts(db: Db, env: Env): TestPorts<MemoryBlobStore>;
export function createTestPorts<Blob extends BlobStore>(
  db: Db,
  env: Env,
  blob: Blob,
): TestPorts<Blob>;
export function createTestPorts(db: Db, env: Env, blob: BlobStore = new MemoryBlobStore()): Ports {
  const store = new PgFakeStateStore(db);
  const dedupe = new PgDedupeStore(db);
  const providers =
    env.NODE_ENV === 'production'
      ? buildContainer(env, { dedupe })
      : {
          llm: new FakeLlm(env),
          embedding: new FakeEmbedding(env),
          identity: new FakeIdentity({ env, expertAppUrl: env.EXPERT_APP_URL, store }),
          esign: new FakeESign({ env, expertAppUrl: env.EXPERT_APP_URL, blob, store }),
          transcription: new FakeTranscription(env),
        };
  return {
    ...providers,
    blob,
    queue: new MemoryQueue({ dedupe }),
    email: new MemoryEmail(),
    dedupe,
  };
}

const TEST_ADAPTER = 'test-adapter';
registerProviderStandIns(TEST_ADAPTER);
type TestPorts<Blob extends BlobStore> = Ports & { blob: Blob };

export interface TestApp<Blob extends BlobStore = MemoryBlobStore> {
  app: FastifyInstance;
  deps: AppDeps & { ports: TestPorts<Blob> };
}

type TestAppOptions<Blob extends BlobStore> = {
  env?: Partial<Env>;
  ports?: Partial<TestPorts<Blob>>;
  log?: AppLogger;
};

export function createTestApp(db: Db, options?: TestAppOptions<MemoryBlobStore>): TestApp;
export function createTestApp(db: Db, options: TestAppOptions<BlobStore>): TestApp<BlobStore>;
export function createTestApp(db: Db, options: TestAppOptions<BlobStore> = {}): TestApp<BlobStore> {
  const env: Env = { ...loadTestEnv(), NODE_ENV: 'test', ...options.env };
  const { blob, ...overrides } = options.ports ?? {};
  if (
    env.NODE_ENV === 'production' ||
    env.IDENTITY_PROVIDER !== 'fake' ||
    env.ESIGN_PROVIDER !== 'fake'
  ) {
    if (env.NODE_ENV === 'production' || env.IDENTITY_PROVIDER !== 'fake')
      env.IDENTITY_PROVIDER = TEST_ADAPTER;
    if (env.NODE_ENV === 'production' || env.ESIGN_PROVIDER !== 'fake')
      env.ESIGN_PROVIDER = TEST_ADAPTER;
    if (env.NODE_ENV === 'production') {
      env.LLM_PROVIDER = TEST_ADAPTER;
      env.EMBEDDING_PROVIDER = TEST_ADAPTER;
      env.TRANSCRIPTION_PROVIDER = TEST_ADAPTER;
    }
  }
  const ports = createTestPorts(db, env, blob ?? new MemoryBlobStore());
  if (
    env.NODE_ENV !== 'production' &&
    (env.IDENTITY_PROVIDER === TEST_ADAPTER || env.ESIGN_PROVIDER === TEST_ADAPTER)
  ) {
    const registered = buildContainer(env, { dedupe: ports.dedupe });
    if (env.IDENTITY_PROVIDER === TEST_ADAPTER) ports.identity = registered.identity;
    if (env.ESIGN_PROVIDER === TEST_ADAPTER) ports.esign = registered.esign;
  }
  Object.assign(ports, overrides);
  const deps = {
    db,
    env,
    ports,
    log: options.log ?? silentLogger,
    seams: createSeams({ db, ports, env }),
  };
  return { app: buildServer(deps), deps };
}

/** An account that can sign in with `TEST_PASSWORD`. */
export async function insertAccount(db: Db, role: UserRole) {
  const user = await insertUser(db, role);
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(TEST_PASSWORD) })
    .where(eq(users.id, user.id));
  return user;
}

export interface CallResult<T = unknown> {
  status: number;
  data: T | undefined;
  error: { message: string; data: ApiErrorData } | undefined;
  setCookies: string[];
  raw: string;
}

/**
 * A browser with one cookie jar for both apps, as on localhost. `headers`
 * override what a page on the site would send; undefined leaves one out.
 */
export class TestBrowser {
  readonly cookies = new Map<string, string>();

  constructor(
    private readonly target: TestApp<BlobStore>,
    private readonly ip = '127.0.0.1',
  ) {}

  query<T = unknown>(site: Site | null, path: string, input?: unknown, headers: Headers = {}) {
    const suffix = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
    return this.send<T>('GET', site, `${path}${suffix}`, undefined, headers);
  }

  mutate<T = unknown>(site: Site | null, path: string, input?: unknown, headers: Headers = {}) {
    return this.send<T>('POST', site, path, input ?? {}, headers);
  }

  signIn(site: Site | null, email: string, password = TEST_PASSWORD, headers: Headers = {}) {
    return this.mutate(site, 'auth.signIn', { email, password }, headers);
  }

  private async send<T>(
    method: 'GET' | 'POST',
    site: Site | null,
    path: string,
    body: unknown,
    extra: Headers,
  ): Promise<CallResult<T>> {
    const { env } = this.target.deps;
    const production = env.NODE_ENV === 'production';
    const headers = Object.fromEntries(
      Object.entries({
        'content-type': body === undefined ? undefined : 'application/json',
        cookie:
          this.cookies.size === 0
            ? undefined
            : [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        [production ? 'x-aptura-edge' : 'x-aptura-app']: site ?? undefined,
        origin: site === 'ops' ? env.OPS_APP_URL : env.EXPERT_APP_URL,
        // What CloudFront and the load balancer add.
        'x-forwarded-for': production ? `${this.ip}, 130.176.1.1` : undefined,
        ...extra,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const response = await this.target.app.inject({
      method,
      url: `/api/trpc/${path}`,
      headers,
      remoteAddress: production ? '10.0.1.5' : this.ip,
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

    for (const cookie of response.cookies) {
      if (cookie.value === '' || cookie.maxAge === 0) this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
    const setCookie = response.headers['set-cookie'];
    const parsed = parseJson(response.body);
    return {
      status: response.statusCode,
      data: parsed.result?.data as T | undefined,
      error: parsed.error as CallResult['error'],
      setCookies: setCookie === undefined ? [] : [setCookie].flat(),
      raw: response.body,
    };
  }
}

type Headers = Record<string, string | undefined>;

function parseJson(body: string): { result?: { data: unknown }; error?: unknown } {
  return JSON.parse(body) as { result?: { data: unknown }; error?: unknown };
}

/** Replay a browser's cookies on a separate pool without sharing its cookie jar. */
export async function withTestReplica<T>(
  db: Db,
  source: TestBrowser,
  run: (browser: TestBrowser, target: TestApp<BlobStore>) => Promise<T>,
  ports?: Partial<Ports>,
): Promise<T> {
  const target = createTestApp(db, { ports });
  const browser = new TestBrowser(target);
  for (const [key, value] of source.cookies) browser.cookies.set(key, value);
  try {
    return await run(browser, target);
  } finally {
    await target.app.close();
  }
}
