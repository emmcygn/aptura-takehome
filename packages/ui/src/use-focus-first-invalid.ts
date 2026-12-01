import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Some query libraries show a server error slightly after the promise settles. */
const LATE_ERRORS_MS = 500;

const FOCUSABLE = [
  'input:not(:disabled, [type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'button:not(:disabled)',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** One submit. It is over once focus has moved, the person has carried on, or time has run out. */
type Attempt = {
  form: HTMLFormElement;
  focusedAtStart: Element | null;
  ended: AbortController;
};

/** Focuses the first invalid control on the page. Returns false if there is none to focus. */
function focusFirstInvalid(form: HTMLFormElement): boolean {
  for (const invalid of form.querySelectorAll('[aria-invalid]:not([aria-invalid="false"])')) {
    // A group, such as radio buttons, is marked invalid itself but cannot be focused.
    const target = invalid.matches(FOCUSABLE)
      ? invalid
      : (invalid.querySelector('input:checked:not(:disabled)') ?? invalid.querySelector(FOCUSABLE));
    if (!(target instanceof HTMLElement)) continue;
    target.focus();
    if (document.activeElement === target) return true;
  }
  return false;
}

/**
 * After a failed submit, moves focus to the first invalid field. It only acts on errors that
 * follow a submit, at most once each time, and never if the person has typed or moved since.
 */
export function useFocusFirstInvalid(): {
  start: (form: HTMLFormElement) => Attempt;
  finish: (attempt: Attempt) => void;
} {
  const current = useRef<Attempt | null>(null);
  const [finished, setFinished] = useState<Attempt | null>(null);

  const start = useCallback((form: HTMLFormElement): Attempt => {
    current.current?.ended.abort();
    const attempt = { form, focusedAtStart: document.activeElement, ended: new AbortController() };
    current.current = attempt;
    const onInteraction = ({ target }: Event): void => {
      if (!(target instanceof Element)) return;
      // Native controls can belong to a form elsewhere in the document. Resolve ownership at
      // the time of the event, so added controls and changes to the form attribute/ID work.
      const owner = 'form' in target ? target.form : target.closest('form');
      if (owner === form) attempt.ended.abort();
    };
    for (const type of ['input', 'change', 'focusin']) {
      form.getRootNode().addEventListener(type, onInteraction, {
        capture: true,
        signal: attempt.ended.signal,
      });
    }
    return attempt;
  }, []);

  useLayoutEffect(() => () => current.current?.ended.abort(), []);

  // Runs after React has put the errors on the page, so each one is already linked to its field.
  useEffect(() => {
    if (!finished || finished.ended.signal.aborted) return;
    const { form, focusedAtStart, ended } = finished;

    const tryToFocus = (): void => {
      if (ended.signal.aborted) return;
      const focused = document.activeElement;
      const moved = focused !== focusedAtStart && focused !== document.body;
      if (moved || focusFirstInvalid(form)) ended.abort();
    };

    const observer = new MutationObserver(tryToFocus);
    const timer = setTimeout(() => ended.abort(), LATE_ERRORS_MS);
    const stop = (): void => {
      ended.signal.removeEventListener('abort', stop);
      observer.disconnect();
      clearTimeout(timer);
    };
    ended.signal.addEventListener('abort', stop);
    observer.observe(form, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-invalid'],
    });
    tryToFocus();
    return stop;
  }, [finished]);

  return {
    start,
    finish: (attempt) => {
      if (!attempt.ended.signal.aborted) setFinished(attempt);
    },
  };
}
