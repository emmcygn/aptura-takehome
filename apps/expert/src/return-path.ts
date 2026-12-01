/** Only accept paths we can pass through the router without browser normalization. */
export function safeReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  if (!/^[\x21-\x7e]+$/.test(value) || /[%\\]/.test(value)) return undefined;
  const path = value.split(/[?#]/, 1)[0];
  if (!path || !/^\/[A-Za-z0-9._~/-]*$/.test(path) || path.includes('//')) return undefined;
  const segments = path.split('/');
  if (segments.some((part) => part === '.' || part === '..')) return undefined;
  const first = segments[1]?.toLowerCase();
  if (first === 'sign-in' || first === 'sign-up' || first === 'api') return undefined;
  return value;
}
