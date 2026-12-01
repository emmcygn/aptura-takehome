import { EmptyState, ErrorState, formatDateTime } from '@aptura/ui';
import { describeProblem } from '../../problems';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** IDs from the address bar are checked before they reach the API. */
export const isUuid = (value: string | undefined): value is string =>
  value !== undefined && UUID.test(value);

/** One decimal place, so points read the same everywhere. */
export const points = (value: number) => value.toFixed(1);

export function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

/** A moment such as `1 Dec 2026, 14:02 GMT`, or a calm fallback for a bad value. */
export function when(value: string | null | undefined): string {
  if (!value) return 'Not known';
  try {
    return formatDateTime(value, { timeZone: timeZone() });
  } catch {
    return 'Not known';
  }
}

export function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

export type FailureKind = 'forbidden' | 'not_found' | 'error';

export function failureKind(error: unknown): FailureKind {
  const { status, reason, unavailable } = describeProblem(error);
  if (
    status === 401 ||
    status === 403 ||
    reason === 'wrong_role' ||
    reason === 'wrong_site' ||
    reason === 'signed_out'
  ) {
    return 'forbidden';
  }
  return unavailable || reason === 'not_found' ? 'not_found' : 'error';
}

/** The reason code the API gave, such as `results_changed`. */
export const failureReason = (error: unknown) => describeProblem(error).reason;

/** A saved rule we can't use. Ops can't fix it, so this doesn't offer to try again. */
export function UnsupportedRule() {
  return (
    <EmptyState
      title="This project's rules can't be used"
      titleAs="h3"
      description="One of its saved rules isn't supported, so we can't rank anyone or change the rules. You can't fix this here. Ask the Aptura team to correct the rule."
    />
  );
}

/** What to show when a page could not load: no access, not found, or an error with Try again. */
export function LoadProblem({
  error,
  subject,
  onRetry,
}: {
  error: unknown;
  /** What we tried to load, such as "this project". */
  subject: string;
  onRetry: () => unknown;
}) {
  const kind = failureKind(error);
  const problem = describeProblem(error);
  if (problem.reason === 'unsupported_rule') return <UnsupportedRule />;
  if (kind === 'forbidden') {
    return (
      <EmptyState
        title="You don't have access to this"
        description={`Your account can't open ${subject}. If you think it should, ask the team who looks after access.`}
      />
    );
  }
  if (kind === 'not_found') {
    return (
      <EmptyState
        title={`We couldn't find ${subject}`}
        description="It may have been removed, or the link may be wrong."
      />
    );
  }
  return (
    <ErrorState
      title={`We couldn't load ${subject}`}
      message={
        <>
          {problem.message}
          {problem.requestId && (
            <>
              <br />
              Request ID: {problem.requestId}
            </>
          )}
        </>
      }
      onRetry={onRetry}
    />
  );
}

/** A server-sent link is only followed if it stays inside this app. */
export function safeAppPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\' || code <= 0x1f || code === 0x7f) return null;
  }
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}
