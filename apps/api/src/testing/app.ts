import type { Env } from '@aptura/config';
import { users, type Db, type UserRole } from '@aptura/db';
import { loadTestEnv } from '@aptura/db/testing';
import {
  buildContainer,
  registerAdapter,
  FakeEmbedding,
  FakeESign,
  FakeIdentity,
  FakeLlm,
  FakeTranscription,
  MemoryBlobStore,
  MemoryEmail,
  MemoryQueue,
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
import { silentLogger } from './logger.js';

export const TEST_PASSWORD = 'correct horse battery staple';

/** Ports in memory, except the state that processes share, which is in Postgres. */
export function createTestPorts(db: Db, env: Env): Ports & { blob: MemoryBlobStore } {
  const blob = new MemoryBlobStore();
  const store = new PgFakeStateStore(db);
  const dedupe = new PgDedupeStore(db);
  return {
    blob,
    queue: new MemoryQueue({ dedupe }),
    llm: new FakeLlm(),
    embedding: new FakeEmbedding(),
    identity: new FakeIdentity({ expertAppUrl: env.EXPERT_APP_URL, store }),
    esign: new FakeESign({ expertAppUrl: env.EXPERT_APP_URL, blob, store }),
    transcription: new FakeTranscription(),
    email: new MemoryEmail(),
    dedupe,
  };
}

const TEST_ADAPTER = 'test-adapter';
registerAdapter('identity', TEST_ADAPTER, () => ({
  createSession: () => Promise.reject(new Error('identity test adapter has no session flow')),
  getResult: () => Promise.resolve({ status: 'pending' }),
}));
registerAdapter('esign', TEST_ADAPTER, () => ({
  createEnvelope: () => Promise.reject(new Error('e-sign test adapter has no envelope flow')),
  getStatus: () => Promise.resolve({ status: 'sent' }),
}));

export interface TestApp {
  app: FastifyInstance;
  deps: AppDeps & { ports: Ports & { blob: MemoryBlobStore } };
}

export function createTestApp(
  db: Db,
  options: { env?: Partial<Env>; ports?: Partial<Ports>; log?: AppLogger } = {},
): TestApp {
  const env: Env = { ...loadTestEnv(), NODE_ENV: 'test', ...options.env };
  const ports = createTestPorts(db, env);
  if (
    env.NODE_ENV === 'production' ||
    env.IDENTITY_PROVIDER !== 'fake' ||
    env.ESIGN_PROVIDER !== 'fake'
  ) {
    if (env.NODE_ENV === 'production' || env.IDENTITY_PROVIDER !== 'fake')
      env.IDENTITY_PROVIDER = TEST_ADAPTER;
    if (env.NODE_ENV === 'production' || env.ESIGN_PROVIDER !== 'fake')
      env.ESIGN_PROVIDER = TEST_ADAPTER;
    const registered = buildContainer(env, { dedupe: ports.dedupe });
    if (env.IDENTITY_PROVIDER === TEST_ADAPTER) ports.identity = registered.identity;
    if (env.ESIGN_PROVIDER === TEST_ADAPTER) ports.esign = registered.esign;
  }
  Object.assign(ports, options.ports);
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
    private readonly target: TestApp,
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
