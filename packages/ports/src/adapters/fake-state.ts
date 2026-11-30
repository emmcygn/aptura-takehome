/**
 * Where a fake provider keeps what it knows about each session or envelope.
 * In-memory by default; the API can pass a database-backed one so the fake
 * pages and the worker (separate processes) agree.
 */
export interface FakeStateStore<T> {
  get(ref: string): Promise<T | undefined>;
  set(ref: string, value: T): Promise<void>;
}

export class MemoryFakeStateStore<T> implements FakeStateStore<T> {
  private readonly values = new Map<string, T>();

  get(ref: string): Promise<T | undefined> {
    return Promise.resolve(this.values.get(ref));
  }

  set(ref: string, value: T): Promise<void> {
    this.values.set(ref, value);
    return Promise.resolve();
  }
}
