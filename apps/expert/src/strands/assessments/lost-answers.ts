import type { ApiScope } from '../../trpc';

/*
 * When answers may not be saved, because a refusal cleared them or an attempt ended with answers
 * that were never confirmed, the person is told once, in general words. All that is kept is a
 * counter: that something happened. Never which attempt, which answers, or anything worked out
 * from them. It lives in memory for one sign-in (one tab) and one account, and ends with the
 * sign-in. Nothing a page renders or runs can clear it: only Dismiss can, and Dismiss clears only
 * up to the number the person was shown, so a problem that happens later still shows.
 */

type Store = {
  /** How many problems have happened. Only ever goes up. */
  raised: number;
  /** Dismissed up to here. */
  dismissed: number;
  /** Announced to screen readers up to here. */
  announced: number;
  listeners: Set<() => void>;
};

const stores = new WeakMap<object, Map<string, Store>>();

function notify(store: Store) {
  for (const listener of [...store.listeners]) listener();
}

/**
 * The stores empty themselves when their sign-in ends, whether or not a page is showing. After
 * that a caller gets an empty store that is not kept.
 */
function storeFor(scope: ApiScope, accountId: string): Store {
  const known = stores.get(scope)?.get(accountId);
  if (known) return known;
  const store: Store = { raised: 0, dismissed: 0, announced: 0, listeners: new Set() };
  if (scope.gone.aborted) return store;
  const accounts = stores.get(scope) ?? new Map<string, Store>();
  stores.set(scope, accounts.set(accountId, store));
  scope.gone.addEventListener(
    'abort',
    () => {
      stores.delete(scope);
      store.raised = store.dismissed = store.announced = 0;
      notify(store);
    },
    { once: true },
  );
  return store;
}

/** Something happened that may have cost answers. Nothing about it is kept. */
export function noteLostAnswers(scope: ApiScope, accountId: string) {
  // A sign-in that has ended keeps nothing, not even this.
  if (scope.gone.aborted) return;
  const store = storeFor(scope, accountId);
  store.raised += 1;
  notify(store);
}

/** Clears the notice up to `shown`, the number the person saw. A newer problem stays. */
export function dismissLostAnswers(scope: ApiScope, accountId: string, shown: number) {
  const store = storeFor(scope, accountId);
  if (shown > store.dismissed) {
    store.dismissed = Math.min(shown, store.raised);
    notify(store);
  }
}

/**
 * Says that a notice is about to be announced, and that it has been. True once for each notice,
 * however many pages show it, so moving to another page does not announce it again.
 */
export function claimAnnouncement(scope: ApiScope, accountId: string, shown: number) {
  if (scope.gone.aborted) return false;
  const store = storeFor(scope, accountId);
  if (shown <= store.announced) return false;
  store.announced = shown;
  return true;
}

/** What `useSyncExternalStore` needs. The snapshot is a number: 0 for no notice. */
export function lostNoticeFor(scope: ApiScope, accountId: string) {
  const store = storeFor(scope, accountId);
  return {
    subscribe(listener: () => void) {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    getSnapshot: () => (store.raised > store.dismissed ? store.raised : 0),
  };
}
