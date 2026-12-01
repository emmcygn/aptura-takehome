import type { Env } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { buildContainer, type Ports } from '@aptura/ports';
import { PgFakeStateStore } from './core/fake-providers/store.js';
import { PgDedupeStore } from './core/jobs/dedupe-store.js';
import { createLogger, portsLogger, type AppLogger } from './core/logger.js';
import { createSeams, type Seams } from './seams.js';

/** What the process shares between all requests or jobs. */
export interface AppDeps {
  db: Db;
  ports: Ports;
  env: Env;
  log: AppLogger;
  /** What one strand offers another. Use these, never another module's internals. */
  seams: Seams;
}

/** Wires a real process. The API and the worker share state through Postgres. */
export function createDeps(service: 'api' | 'worker', env: Env): AppDeps {
  const log = createLogger(service);
  const db = createRuntimeDb(env.DATABASE_URL);
  const ports = buildContainer(env, {
    dedupe: new PgDedupeStore(db),
    fakeState: new PgFakeStateStore(db),
    logger: portsLogger(log),
  });
  return { db, ports, env, log, seams: createSeams({ db, ports, env }) };
}

export function createRuntimeDb(value: string, max?: number): Db {
  return createDb(runtimeDatabaseUrl(value), { max, wireTimeoutMs: 7_000 });
}

export function runtimeDatabaseUrl(value: string): string {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')) {
    const error = new Error('DATABASE_URL must be a PostgreSQL URL.');
    error.name = 'DATABASE_URL';
    throw error;
  }
  // Driver timeouts handle pool admission, startup and normal cancellation.
  // The separate socket deadline also covers silent Parse/Describe exchanges.
  const timeouts = {
    connect_timeout: '2',
    queue_timeout: '2',
    query_timeout: '4',
    cancel_timeout: '1',
    statement_timeout: '3000',
    idle_in_transaction_session_timeout: '5000',
  };
  for (const [name, value] of Object.entries(timeouts)) url.searchParams.set(name, value);
  return url.toString();
}
