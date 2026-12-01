import { useRef, useState } from 'react';

/** True for promises, and for the promise-like objects some libraries return. */
export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/**
 * Runs an action, and ignores further calls until its promise settles. The lock is a ref because
 * two quick clicks can both arrive before React re-renders. Rejections are not swallowed; handle
 * expected errors inside the action.
 *
 * `run` returns false when it ignored the call, so the caller can stop the event too.
 */
export function useAsyncAction<Args extends unknown[]>(
  action: ((...args: Args) => unknown) | undefined,
): { run: (...args: Args) => boolean; pending: boolean } {
  const locked = useRef(false);
  const [pending, setPending] = useState(false);

  const run = (...args: Args): boolean => {
    if (locked.current) return false;
    const result = action?.(...args);
    if (isPromiseLike(result)) {
      locked.current = true;
      setPending(true);
      void Promise.resolve(result).finally(() => {
        locked.current = false;
        setPending(false);
      });
    }
    return true;
  };

  return { run, pending };
}
