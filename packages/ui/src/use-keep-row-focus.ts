import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react';

/**
 * Changing layout replaces the focused element, for example when a tablet is rotated. This moves
 * focus to the matching link or button in the same row. Rows are found by `data-row-id`.
 */
export function useKeepRowFocus(layout: unknown): {
  ref: RefObject<HTMLDivElement | null>;
  onFocus: (event: FocusEvent) => void;
  onBlur: () => void;
} {
  const ref = useRef<HTMLDivElement>(null);
  const focused = useRef<{ rowId: string | null; tag: string } | null>(null);

  useLayoutEffect(() => {
    const container = ref.current;
    const last = focused.current;
    if (!container || !last || document.activeElement !== document.body) return;
    const row = [...container.querySelectorAll('[data-row-id]')].find(
      (element) => element.getAttribute('data-row-id') === last.rowId,
    );
    const choices = [
      ...(row ?? container).querySelectorAll<HTMLElement>('a[href], button, select'),
    ];
    (choices.find((element) => element.tagName === last.tag) ?? choices[0])?.focus();
  }, [layout]);

  return {
    ref,
    onFocus: (event) => {
      // React also sends focus events from this table's open menus, which are elsewhere in the page.
      focused.current = ref.current?.contains(event.target)
        ? {
            rowId: event.target.closest('[data-row-id]')?.getAttribute('data-row-id') ?? null,
            tag: event.target.tagName,
          }
        : null;
    },
    // React does not send this when it removes the focused element, only when the person moves on.
    onBlur: () => {
      focused.current = null;
    },
  };
}
