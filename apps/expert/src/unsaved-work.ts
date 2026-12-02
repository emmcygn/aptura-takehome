type Registration = { gone: AbortSignal; check: () => boolean };
const registrations = new Set<Registration>();

/**
 * Asks before someone chooses to sign out while `check` returns true. Pass the
 * API scope's `gone` signal: the check is dropped when that scope is thrown
 * away, so it can never ask about another account. A check must be instant,
 * make no requests and change nothing. Returns how to remove it.
 */
export function registerUnsavedWork(gone: AbortSignal, check: () => boolean): () => void {
  if (gone.aborted) return () => undefined;
  const registration = { gone, check };
  const remove = () => {
    registrations.delete(registration);
    // A page could keep `remove`. Don't let that keep the check, or anything it uses.
    registration.check = () => false;
    gone.removeEventListener('abort', remove);
  };
  registrations.add(registration);
  gone.addEventListener('abort', remove, { once: true });
  return remove;
}

function isUnsaved({ check }: Registration): boolean {
  try {
    return check();
  } catch {
    // The error could hold private text. A faulty check must not stop anyone signing out.
    console.error('An unsaved work check failed');
    return false;
  }
}

/** Only for the Sign out menu item. A forced sign-out must never wait for an answer. */
export function hasUnsavedWork(gone: AbortSignal): boolean {
  const unsaved = [...registrations].some(
    (registration) =>
      // An earlier check may have removed this one.
      registrations.has(registration) && registration.gone === gone && isUnsaved(registration),
  );
  return unsaved && !gone.aborted;
}
