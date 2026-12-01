const projectAssessment = /^\/assessments\/start\/project\/[^/]+\/[^/]+$/;
const contractedPath = /^\/(?:assessments\/start\/step\/[^/]+|assessments)$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const safeValue = /^[\p{L}\p{M}\p{N} ._~-]{0,160}$/u;

export function assessmentConsent(values: URLSearchParams) {
  const [kind] = values.getAll('consentKind');
  const [id] = values.getAll('consentId');
  if (
    values.getAll('consentKind').length !== 1 ||
    values.getAll('consentId').length !== 1 ||
    (kind !== 'offer' && kind !== 'invitation') ||
    !id ||
    !uuid.test(id)
  ) {
    return undefined;
  }
  return { consentKind: kind, consentId: id };
}

export function contractedSearch(href: string) {
  const [, path, search = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(href) ?? [];
  if (!path) return href;
  if (projectAssessment.test(path)) {
    const consent = assessmentConsent(new URLSearchParams(search));
    const query = consent ? `?${new URLSearchParams(consent)}` : '';
    return `${path}${query}${hash}`;
  }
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
    if (projectAssessment.test(path) || contractedPath.test(path)) {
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
