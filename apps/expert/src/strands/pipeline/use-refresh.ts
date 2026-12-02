import { useEffect, useEffectEvent, useState } from 'react';

/**
 * How long a read after Submit may take before the page treats the Submit as uncertain. It is
 * the same 30 s that `session.ts:26` (`requestTimeout`) gives the app's own session requests.
 * `fake-providers.tsx` takes its limit as an argument, so it has no value to copy. This is the
 * page's limit and does not stop the read itself.
 */
export const REFRESH_LIMIT_MS = 30_000;

/**
 * Waits for `work`, but no longer than the limit. A read that fails or runs out of time is
 * `{ ok: false }`, and cannot be told apart from one that was lost. Call `cancel` when the page
 * goes away. It ends the wait as `{ ok: false }` too, so whatever is waiting can finish.
 */
export function withLimit<T>(work: Promise<T>, ms = REFRESH_LIMIT_MS) {
  let timer: number | undefined;
  let cancel: () => void = () => undefined;
  const result = new Promise<{ ok: true; value: T } | { ok: false }>((resolve) => {
    cancel = () => resolve({ ok: false });
    timer = window.setTimeout(cancel, ms);
    work.then((value) => resolve({ ok: true, value }), cancel);
  }).finally(() => window.clearTimeout(timer));
  return { result, cancel };
}

const INTERVAL_MS = 2_000;
const MAX_CHECKS = 15; // 30 seconds.

/** Refreshes when the window gets focus again, or its tab is shown again. */
export function useRefreshOnFocus(refresh: () => void) {
  const onFocus = useEffectEvent(() => {
    if (document.visibilityState === 'visible') refresh();
  });
  useEffect(() => {
    const listener = () => onFocus();
    window.addEventListener('focus', listener);
    document.addEventListener('visibilitychange', listener);
    return () => {
      window.removeEventListener('focus', listener);
      document.removeEventListener('visibilitychange', listener);
    };
  }, []);
}

/**
 * While `active`, checks every 2 seconds for up to 30 seconds. Time when the
 * page is hidden does not count. Then it stops until `checkAgain` is called.
 */
export function usePolling(active: boolean, poll: () => void, checkNow: () => void = poll) {
  const [round, setRound] = useState(0);
  const [stopped, setStopped] = useState(false);
  const check = useEffectEvent(poll);
  const checkOnDemand = useEffectEvent(checkNow);

  useEffect(() => {
    setStopped(false);
    if (!active) return;
    let checks = 0;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      checks += 1;
      check();
      if (checks < MAX_CHECKS) return;
      window.clearInterval(timer);
      setStopped(true);
    }, INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active, round]);

  return {
    stopped: active && stopped,
    checkAgain: () => {
      checkOnDemand();
      setRound((current) => current + 1);
    },
  };
}
