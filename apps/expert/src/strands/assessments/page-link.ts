import { useEffect, useState } from 'react';
import type { Guard } from './delivery-api';

/*
 * A request can wait for a long time: for the server, a timeout or a session check. A function
 * inside a component keeps everything from its render until it finishes, including the answers on
 * the page. So whatever waits is a function outside any component, and is given only IDs and these:
 *
 * - A page link. It is the only way back to the page, and to anything private. It is cut at once
 *   when the page is hidden or left, inside a refusal, and when the sign-in ends. It works again
 *   only for the same page, if it is shown again and access was not refused.
 * - A small store for facts that are not private, such as "a request is running" or the words of a
 *   message. It can be set while the page is hidden, so the page is right when it is shown again.
 */

export type PageLink<T> = { current: T | null };

/** `value` must only be used straight away, and never kept by what is waiting. */
export function usePageLink<T>(guard: Guard, value: T): PageLink<T> {
  const [link] = useState<PageLink<T>>(() => ({ current: null }));
  const { gate } = guard;
  // Every render, so the page as it is now is what hears. The cleanup also runs when the shell
  // hides the page, and the effect runs again when it is shown.
  useEffect(() => {
    link.current = gate.getSnapshot().refused ? null : value;
    return () => {
      link.current = null;
    };
  });
  useEffect(
    () =>
      gate.subscribe(() => {
        if (gate.getSnapshot().refused) link.current = null;
      }),
    [gate, link],
  );
  return link;
}

/** What a page shows about its own requests. Nothing private may go in one. */
export type SafeStore<T> = {
  getSnapshot: () => T;
  subscribe: (listener: () => void) => () => void;
  set: (change: Partial<T>) => void;
};

export function makeSafeStore<T extends object>(initial: T): SafeStore<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(change) {
      state = { ...state, ...change };
      for (const listener of [...listeners]) listener();
    },
  };
}
