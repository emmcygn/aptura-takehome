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
  const db = createDb(env.DATABASE_URL);
  const ports = buildContainer(env, {
    dedupe: new PgDedupeStore(db),
    fakeState: new PgFakeStateStore(db),
    logger: portsLogger(log),
  });
  return { db, ports, env, log, seams: createSeams({ db, ports, env }) };
}
