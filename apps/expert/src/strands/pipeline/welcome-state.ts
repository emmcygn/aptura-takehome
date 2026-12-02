/*
 * The guided setup at `/welcome`: a CV, then the details the rest of the journey needs.
 *
 * The server decides whether it is finished (`onboarding.status`). The page only remembers one
 * thing of its own: that the expert chose "I'll finish later" in this tab. Then Home shows a
 * banner instead of sending them back to `/welcome`. A new tab or visit asks again.
 */

export const WELCOME_PATH = '/welcome';

/** The cached `onboarding.status` read. Every page that shows setup progress shares it. */
export const welcomeStatusKey = (accountId: string) =>
  ['pipeline', 'welcome-status', accountId] as const;

export type WelcomeStep = 'cv' | 'details';

const KEY = 'aptura.welcome-later';
/** If storage is blocked, remember for this page load so the expert is never trapped. */
const fallback = new Set<string>();

/** "I'll finish later": no redirect to `/welcome` for this account in this tab. */
export function finishLater(accountId: string) {
  fallback.add(accountId);
  try {
    sessionStorage.setItem(KEY, accountId);
  } catch {
    // The in-memory note above is enough for this visit.
  }
}

export function choseFinishLater(accountId: string): boolean {
  if (fallback.has(accountId)) return true;
  try {
    return sessionStorage.getItem(KEY) === accountId;
  } catch {
    return false;
  }
}

/** For tests. */
export function forgetFinishLater() {
  fallback.clear();
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing to forget.
  }
}
