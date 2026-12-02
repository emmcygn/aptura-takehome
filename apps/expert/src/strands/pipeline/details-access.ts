import { hashKey, type QueryClient } from '@tanstack/react-query';
import { flushSync } from 'react-dom';
import { describeProblem } from '../../problems';
import type { ApiScope } from '../../trpc';
import { applicationsKey, jobKey } from './application-text';
import { LOST_ACCESS } from './submit-locks';
import { withLimit } from './use-refresh';

/** The query that holds the expert's own details. Profile and every draft share it. */
export const detailsKey = ['experts', 'my-details'] as const;

/**
 * One access state for each sign-in, shared by every page here that shows private data. A page
 * cannot tell whether a refusal is about one record or the whole account, so any refusal hides
 * and clears them all, even if the page that asked has gone.
 *
 * Every refusal starts a new period, always in this order:
 * 1. Hide every page at once, so nothing private is shown and no page can read.
 * 2. Remove everything private from the cache. This also stops its reads.
 * 3. Only then allow new reads. Each page makes its own, and shows only those.
 *
 * Every read remembers the period it started in. A reply from an earlier period never counts,
 * whenever it comes. Markers for saves, CVs, Submit and Withdraw are never touched, because
 * losing access settles none of them.
 *
 * It belongs to the query client, which belongs to one API scope (`trpc.ts`). A new sign-in or
 * account gets a new one, so a late reply from an old scope can only reach the old state. The
 * map is weak, and pages stop listening when they go, so it ends with that scope.
 */
export type AccessState = {
  period: number;
  /** Pages that were opened before this period are closed until the person chooses Retry. */
  closedAt: number;
  /** Everything is hidden while this is true. */
  checking: boolean;
  /** What one page says, after its own new read works. */
  notice: { owner: object; text: string } | null;
};

function createStore(cache: QueryClient) {
  let state: AccessState = { period: 0, closedAt: -1, checking: false, notice: null };
  const listeners = new Set<() => void>();
  const hashes = new Set<string>();
  const set = (next: Partial<AccessState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener();
  };
  /** Hides every page, clears the data, and leaves everything hidden. Gives the new period. */
  function hideAndClear(): number {
    const period = state.period + 1;
    flushSync(() => set({ period, checking: true, notice: null }));
    // Only these. Markers are also under `pipeline`, and must stay.
    for (const queryKey of [
      detailsKey,
      applicationsKey,
      ['pipeline', 'application'],
      ['pipeline', 'job'],
      ['pipeline', 'jobs'],
    ]) {
      cache.removeQueries({ queryKey });
    }
    // And whatever else was read through `privateQuery`, such as another section's data.
    cache.removeQueries({ predicate: ({ queryHash }) => hashes.has(queryHash) });
    return period;
  }
  return {
    get: () => state,
    /** Says that this key holds private data, so a refusal removes it. */
    addKey: (key: readonly unknown[]) => void hashes.add(hashKey(key)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Keeps every page that is open now hidden until Retry. A page opened later reads anew. */
    close() {
      set({ closedAt: hideAndClear(), checking: false });
    },
    /** Lets each open page make its own new read. If that fails, the page offers Retry. */
    readAgain(notice: AccessState['notice']) {
      hideAndClear();
      set({ checking: false, notice });
    },
    /** Keeps everything hidden until `read` works. If it does not, only Retry can show a page. */
    async checkFirst(read: () => Promise<unknown>, notice: AccessState['notice']) {
      const period = hideAndClear();
      // It starts after everything is hidden and clear. The limit means it cannot get stuck.
      const { ok } = await withLimit(read()).result;
      // Another refusal has started since, so this answer is too old to count.
      if (state.period !== period) return;
      if (ok) set({ checking: false, notice });
      // A new period also closes pages that were opened during the check.
      else set({ period: period + 1, closedAt: period + 1, checking: false });
    },
    clearNotice(owner: object) {
      if (state.notice?.owner === owner) set({ notice: null });
    },
  };
}
export type AccessStore = ReturnType<typeof createStore>;

const stores = new WeakMap<QueryClient, AccessStore>();
export function accessStore(cache: QueryClient): AccessStore {
  let store = stores.get(cache);
  if (store === undefined) {
    store = createStore(cache);
    stores.set(cache, store);
  }
  return store;
}

export const isLostAccess = (error: unknown): boolean =>
  LOST_ACCESS.includes(describeProblem(error).status);

/**
 * Options for a private read. Use this instead of `scope.query` for all private data here. A
 * refusal closes every page, and a success counts only in the period it started in.
 */
export function privateQuery<T>(
  scope: Pick<ApiScope, 'query'>,
  cache: QueryClient,
  key: readonly unknown[],
  read: (rpc: ApiScope['rpc'], signal: AbortSignal) => Promise<T>,
  isLost: (error: unknown) => boolean = isLostAccess,
) {
  const store = accessStore(cache);
  store.addKey(key);
  return scope.query(key, async (rpc, signal) => {
    const { period } = store.get();
    let data: T;
    try {
      data = await read(rpc, signal);
    } catch (error) {
      if (isLost(error)) store.close();
      throw error;
    }
    if (store.get().period !== period) {
      throw new DOMException('Access was lost after this read started', 'AbortError');
    }
    return data;
  });
}

/**
 * One job, with this expert's own application state. Jobs close in normal use, so a 404 or 410
 * here only means that this job is unavailable. A 401 or 403 is about the account.
 */
export const jobQuery = (scope: Pick<ApiScope, 'query'>, cache: QueryClient, jobId: string) =>
  privateQuery(
    scope,
    cache,
    jobKey(jobId),
    (rpc, signal) => rpc.jobs.get.query({ jobId }, { signal }),
    (error) => {
      const { status } = describeProblem(error);
      return status === 401 || status === 403;
    },
  );

/**
 * Waits for a request that has been sent, but only until `signal` stops. Leaving a page does not
 * cancel the request itself, because its late reply may still say that access is lost. A late
 * reply does nothing else, so the caller must already treat a stopped request as uncertain.
 * To stop one that has not been sent, throw in `forWrite`'s callback.
 */
export function untilStopped<T>(
  request: Promise<T>,
  signal: AbortSignal,
  access: { close: () => void; closeIfLost: (error: unknown) => boolean },
  isRefusal: (result: T) => boolean = () => false,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException('Stopped', 'AbortError'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    void request
      .then(
        (result) => {
          if (signal.aborted && isRefusal(result)) access.close();
          resolve(result);
        },
        (error: unknown) => {
          if (signal.aborted) access.closeIfLost(error);
          reject(error instanceof Error ? error : new Error('The request failed'));
        },
      )
      .finally(() => signal.removeEventListener('abort', stop));
  });
}
