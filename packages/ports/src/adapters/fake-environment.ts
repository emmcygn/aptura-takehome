import { AsyncLocalStorage } from 'node:async_hooks';
import type { DemoEnv, Env } from '@aptura/config';
// The demo check only, so worker bundles don't load the env-file reader.
import { isApprovedDemo } from '@aptura/config/demo';

type Environment = Pick<Env, 'NODE_ENV'>;
/**
 * `production` marks calls through a production provider. `demo` marks work that
 * `inApprovedDemo` checked first. Nothing else can set either one.
 */
const mode = new AsyncLocalStorage<'production' | 'demo'>();

export class FakeInProductionError extends Error {
  constructor() {
    super('Fake providers are disabled in production');
  }
}

export function assertFakeAllowed(env: Environment): void {
  const current = mode.getStore();
  if (current === 'demo') return;
  if (env.NODE_ENV === 'production' || current === 'production') throw new FakeInProductionError();
}

export function inProductionProvider<T>(work: () => T): T {
  return mode.run('production', work);
}

/**
 * Runs `work` with the built-in fakes allowed, but only for the checked settings
 * of the short AWS demo (`DEMO_DEPLOYMENT_ID`). Anything else is refused.
 */
export function inApprovedDemo<T>(env: DemoEnv, work: () => T): T {
  if (!isApprovedDemo(env)) throw new FakeInProductionError();
  return mode.run('demo', work);
}
