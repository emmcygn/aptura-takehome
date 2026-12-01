import { useRef, useState } from 'react';

/**
 * Runs an action, and ignores further calls until its promise settles. The lock is a ref because
 * two quick clicks can both arrive before React re-renders. Rejections are not swallowed; handle
 * expected errors inside the action.
 */
export function useAsyncAction<Args extends unknown[]>(
  action: ((...args: Args) => unknown) | undefined,
): { run: (...args: Args) => void; pending: boolean } {
  const locked = useRef(false);
  const [pending, setPending] = useState(false);

  const run = (...args: Args): void => {
    if (locked.current) return;
    const result = action?.(...args);
    if (!(result instanceof Promise)) return;
    locked.current = true;
    setPending(true);
    void result.finally(() => {
      locked.current = false;
      setPending(false);
    });
  };

  return { run, pending };
}
