import { useRef } from 'react';

/**
 * Radix only returns focus to its own trigger component, and our dialogs are opened by app state
 * instead. This remembers what had focus when the dialog opened. If that has gone (say, its row
 * was deleted), focus goes to the main content, so keyboard users do not start again at the top.
 */
export function useReturnFocus(): {
  remember: () => void;
  restore: (event: Event) => void;
} {
  const opener = useRef<Element | null>(null);
  return {
    remember: () => {
      opener.current = document.activeElement;
    },
    restore: (event) => {
      event.preventDefault();
      const element = opener.current;
      const usable =
        element instanceof HTMLElement && element.isConnected && element !== document.body;
      const target = usable ? element : document.querySelector<HTMLElement>('main[tabindex="-1"]');
      target?.focus();
    },
  };
}
