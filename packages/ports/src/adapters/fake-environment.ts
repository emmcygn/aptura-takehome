import { AsyncLocalStorage } from 'node:async_hooks';
import type { Env } from '@aptura/config';

type Environment = Pick<Env, 'NODE_ENV'>;
const production = new AsyncLocalStorage<boolean>();

export class FakeInProductionError extends Error {
  constructor() {
    super('Fake providers are disabled in production');
  }
}

export function assertFakeAllowed(env: Environment): void {
  if (env.NODE_ENV === 'production' || production.getStore()) throw new FakeInProductionError();
}

export function inProductionProvider<T>(work: () => T): T {
  return production.run(true, work);
}
