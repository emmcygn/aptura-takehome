import { vi } from 'vitest';

/**
 * Replaces `matchMedia`, which jsdom does not have. Every query gives the same answer. Call the
 * returned function to change the answer, as resizing the window would. Undo this with
 * `vi.unstubAllGlobals()`.
 */
export function stubMatchMedia(initial: boolean): (matches: boolean) => void {
  let matches = initial;
  const listeners = new Set<(event: { matches: boolean }) => void>();
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return matches;
    },
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) =>
      listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) =>
      listeners.delete(listener),
  }));
  return (next) => {
    matches = next;
    for (const listener of [...listeners]) listener({ matches });
  };
}
