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
  set(ref: string, value: unknown): Promise<void>;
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
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
