/** The domain is reserved for addresses written by expert erasure. */
export const ERASED_EMAIL_DOMAIN = '@erased.invalid';

export function isReservedAccountEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(ERASED_EMAIL_DOMAIN);
}
