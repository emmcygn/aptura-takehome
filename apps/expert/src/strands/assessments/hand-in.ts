import type { ApiScope } from '../../trpc';

/*
 * A hand-in that may have gone through. This keeps two facts, in memory, for one sign-in (one tab),
 * account and attempt, and nothing else: how many hand-in requests have been sent and not yet
 * answered by the server, and whether any hand-in was accepted (`submitted`). A request that is
 * still running counts from the moment it is sent. One whose reply was lost, cancelled or given up
 * on, or that got a temporary error, stays counted, because it may still finish. A reply that the
 * server really gave ends that request's count, even if it comes too late for the page to use. A
 * reply to a later request proves nothing about an earlier one. An accepted hand-in is remembered
 * for the rest of the sign-in, so a later refusal can never be taken to mean "not handed in".
 * Nothing about the answers or the requests is kept, and a new sign-in starts empty, from what the
 * server says. Pages that show it subscribe, so what they say follows the count as it changes.
 */

type Store = {
  counts: Map<string, number>;
  accepted: Set<string>;
  listeners: Set<() => void>;
};
const stores = new WeakMap<object, Store>();
const keyOf = (accountId: string, attemptId: string) => `${accountId}:${attemptId}`;

/**
 * The store empties itself when its sign-in ends, whether or not a page is showing. After that a
 * caller gets an empty store that is not kept.
 */
function storeFor(scope: ApiScope): Store {
  const known = stores.get(scope);
  if (known) return known;
  const store: Store = { counts: new Map(), accepted: new Set(), listeners: new Set() };
  if (scope.gone.aborted) return store;
  stores.set(scope, store);
  scope.gone.addEventListener(
    'abort',
    () => {
      stores.delete(scope);
      store.counts.clear();
      store.accepted.clear();
      for (const listener of [...store.listeners]) listener();
    },
    { once: true },
  );
  return store;
}

/** A hand-in that was sent and has not been answered, so it may still go through. */
export function handInMaybe(scope: ApiScope, accountId: string, attemptId: string) {
  return (stores.get(scope)?.counts.get(keyOf(accountId, attemptId)) ?? 0) > 0;
}

/**
 * A hand-in that may have worked: one is unanswered, or one was accepted. While this is true,
 * nothing may say that the answers were not handed in.
 */
export function handInUnsure(scope: ApiScope, accountId: string, attemptId: string) {
  const store = stores.get(scope);
  if (!store) return false;
  const key = keyOf(accountId, attemptId);
  return (store.counts.get(key) ?? 0) > 0 || store.accepted.has(key);
}

/** What `useSyncExternalStore` needs. Every snapshot is a boolean or a number, so it is stable. */
function watch<T extends boolean | number>(scope: ApiScope, read: (store: Store) => T) {
  const store = storeFor(scope);
  return {
    subscribe(listener: () => void) {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    getSnapshot: () => read(store),
  };
}

/** Follows `handInMaybe`. */
export function handInFor(scope: ApiScope, accountId: string, attemptId: string) {
  const key = keyOf(accountId, attemptId);
  return watch(scope, (store) => (store.counts.get(key) ?? 0) > 0);
}

/**
 * Follows whether a hand-in for this attempt was accepted. The attempt has then ended for good, so
 * nothing may show it as open, whatever an older reply says.
 */
export function acceptedFor(scope: ApiScope, accountId: string, attemptId: string) {
  const key = keyOf(accountId, attemptId);
  return watch(scope, (store) => store.accepted.has(key));
}

/** Follows how many of this account's attempts have an accepted hand-in. */
export function acceptedCountFor(scope: ApiScope, accountId: string) {
  const prefix = keyOf(accountId, '');
  return watch(
    scope,
    (store) => [...store.accepted].filter((key) => key.startsWith(prefix)).length,
  );
}

function change(store: Store, key: string, by: 1 | -1) {
  const now = (store.counts.get(key) ?? 0) + by;
  if (now > 0) store.counts.set(key, now);
  else store.counts.delete(key);
  for (const listener of [...store.listeners]) listener();
}

/**
 * Call when a hand-in is sent. `answered` is for a definite answer that is not an acceptance.
 * `accepted` is for a `submitted` reply. `replied` takes a whole reply and picks one of them: only
 * `submitted` counts as accepted, not `stale`, `closed` or `access_ended`. Each ends the count once.
 */
export function beginHandIn(scope: ApiScope, accountId: string, attemptId: string) {
  // A sign-in that has ended keeps nothing.
  if (scope.gone.aborted) {
    return { answered() {}, accepted() {}, replied(_reply: { outcome?: string }) {} };
  }
  const store = storeFor(scope);
  const key = keyOf(accountId, attemptId);
  change(store, key, 1);
  let done = false;
  // A reply can come after the sign-in has ended. It must not fill the emptied store again.
  const answered = () => {
    if (done || scope.gone.aborted) return;
    done = true;
    change(store, key, -1);
  };
  const accepted = () => {
    if (scope.gone.aborted) return;
    store.accepted.add(key);
    // `answered` tells the pages, but only the first time.
    if (done) for (const listener of [...store.listeners]) listener();
    else answered();
  };
  return {
    answered,
    accepted,
    replied(reply: { outcome?: string }) {
      if (reply.outcome === 'submitted') accepted();
      else answered();
    },
  };
}
