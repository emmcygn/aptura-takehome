import { EmptyState, ErrorState, formatDateTime } from '@aptura/ui';
import type { QueryClient } from '@tanstack/react-query';
import { failureKind, NoAccess } from '../../access';
import { describeProblem } from '../../problems';

export { AccessBoundary, failureKind, watchAccess } from '../../access';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** IDs from the address bar are checked before they reach the API. */
export const isUuid = (value: string | undefined): value is string =>
  value !== undefined && UUID.test(value);

/** One decimal place, so points read the same everywhere. */
export const points = (value: number) => value.toFixed(1);

function timeZone() {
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
  if (kind === 'forbidden') return <NoAccess subject={subject} />;
  if (problem.reason === 'unsupported_rule') return <UnsupportedRule />;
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

/** Loads this project's ranking again, but only where it's showing. */
export function refreshRanking(client: QueryClient, projectId: string) {
  for (const name of ['matches', 'rules']) {
    void client.invalidateQueries({ queryKey: ['talent', name, projectId] });
  }
}

/** A project's staffing page. Check the ID with `isUuid` first. */
export const staffingPath = (projectId: string) => `/projects/${projectId}/staffing`;

/** Show this once in each ranking or search section. Staffing status is never loaded here. */
export function StaffingNote() {
  return (
    <p>
      Staffing status isn't shown here. The project's staffing page lists people whose application
      for this project is ready.
    </p>
  );
}
