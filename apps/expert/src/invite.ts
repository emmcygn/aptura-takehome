/*
 * An outreach invite link is `/sign-up?invite=<token>`. The sign-up page keeps
 * the token in this tab's session storage, then sends the new account to
 * `/welcome`, which claims it once and forgets it. Nothing else reads it.
 */
const KEY = 'aptura.outreach-invite';
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const WELCOME = '/welcome';

export function rememberInvite(value: unknown): boolean {
  if (typeof value !== 'string' || !TOKEN.test(value)) return false;
  try {
    sessionStorage.setItem(KEY, value);
    return true;
  } catch {
    return false;
  }
}

export function hasInvite(): boolean {
  try {
    return TOKEN.test(sessionStorage.getItem(KEY) ?? '');
  } catch {
    return false;
  }
}

/** Returns the token once and removes it. */
export function takeInvite(): string | null {
  try {
    const value = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return value !== null && TOKEN.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function isInviteToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}
