import { isDeepStrictEqual } from 'node:util';

/**
 * Where the fake providers keep what they know about each session or
 * envelope, keyed by provider ref (`fake-idv-...`, `fake-env-...`; the
 * prefixes keep the two apart, so one store serves both). Values are
 * JSON-serializable. In-memory by default; the API passes a database-backed
 * one (`buildContainer(env, { fakeState })`) so the fake pages, API instances
 * and the worker all agree.
 */
export interface FakeStateStore {
  get(ref: string): Promise<unknown>;
  /** Creates the entry. */
  set(ref: string, value: unknown): Promise<void>;
  /**
   * Atomically changes the entry from `expected` to `next`. False, with
   * nothing written, if it holds anything else or no longer exists. So of two
   * answers the first one wins, and a late one cannot bring back an entry that
   * erasure deleted.
   */
  replace(ref: string, expected: unknown, next: unknown): Promise<boolean>;
}

export class MemoryFakeStateStore implements FakeStateStore {
  private readonly values = new Map<string, unknown>();

  get(ref: string): Promise<unknown> {
    return Promise.resolve(this.values.get(ref));
  }

  set(ref: string, value: unknown): Promise<void> {
    this.values.set(ref, value);
    return Promise.resolve();
  }

  replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
    if (!this.values.has(ref) || !isDeepStrictEqual(this.values.get(ref), expected)) {
      return Promise.resolve(false);
    }
    this.values.set(ref, next);
    return Promise.resolve(true);
  }

  delete(ref: string): void {
    this.values.delete(ref);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
