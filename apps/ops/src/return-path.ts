const contractedPath = /^\/projects\/[^/]+\/staffing$/;
const safeValue = /^[\p{L}\p{M}\p{N} ._~-]{0,160}$/u;

export function contractedSearch(href: string) {
  const [, path, , hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(href) ?? [];
  if (!path) return href;
  return contractedPath.test(path) ? path + hash : href;
}

/** Validate the path before decoding any search or fragment data. */
export function safeReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !/^[\x21-\x7e]+$/.test(value)) {
    return undefined;
  }
  if (value.includes('\\')) return undefined;
  const [, path, search = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(value) ?? [];
  if (!path || !/^\/[A-Za-z0-9._~/-]*$/.test(path) || path.includes('//')) return undefined;
  const segments = path.split('/');
  if (segments.some((part) => part === '.' || part === '..')) return undefined;
  if (/^\/(?:sign-in|sign-up|api|fake)(?:\/|$)/i.test(path)) return undefined;

  try {
    const decoded = decodeURIComponent(search + hash);
    if (
      [...decoded].some((character) => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127 || code === 92;
      })
    )
      return undefined;
    const fragment = hash && safeValue.test(decodeURIComponent(hash.slice(1))) ? hash : '';
    if (contractedPath.test(path)) {
      return contractedSearch(path + search + fragment);
    }
    const safeSearch = search
      .slice(1)
      .split('&')
      .filter((entry) => {
        const fields = new URLSearchParams(entry);
        return (
          [...fields].every(
            ([key, text]) => (key === 'view' || key === 'filter') && safeValue.test(text),
          ) && fields.size === 1
        );
      });
    return path + (safeSearch.length ? `?${safeSearch.join('&')}` : '') + fragment;
  } catch {
    return undefined;
  }
}
