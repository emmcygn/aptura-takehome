import { Button, EmptyState } from '@aptura/ui';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { describeProblem } from './problems';
import { usePrivateApi } from './router';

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

/** Counts each time a sign-in is refused access, and tells every view that uses it at once. */
interface AccessLosses {
  count: number;
  listeners: Set<() => void>;
  subscribe: (listener: () => void) => () => void;
}
/** Data that is cleared together. Ranking, search, staffing and projects need the same ops access. */
const SHARED_KEYS = [
  ['talent'],
  ['pipeline', 'staffing'],
  ['pipeline', 'expert-record'],
  ['projects'],
  ['pipeline', 'stuck'],
  ['pipeline', 'assessments'],
] as const;
const isShared = (queryKey: QueryKey) =>
  SHARED_KEYS.some((key) => key.every((part, index) => queryKey[index] === part));

const lossesByClient = new WeakMap<QueryClient, AccessLosses>();

/** Each sign-in has its own query client, so a refusal for an old one can't affect a new one. */
function lossesFor(client: QueryClient): AccessLosses {
  const existing = lossesByClient.get(client);
  if (existing) return existing;
  const listeners = new Set<() => void>();
  const losses: AccessLosses = {
    count: 0,
    listeners,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  lossesByClient.set(client, losses);
  // Covers every shared query, including reloads. A cancelled query never reports an error.
  client.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'error' &&
      isShared(event.query.queryKey)
    ) {
      reportFailure(client, event.action.error);
    }
  });
  return losses;
}

function reportFailure(client: QueryClient, error: unknown) {
  if (failureKind(error) !== 'forbidden') return;
  const losses = lossesFor(client);
  losses.count += 1;
  // Take the views off the page first, so clearing their data can't make them load it again.
  flushSync(() => losses.listeners.forEach((listener) => listener()));
  // This also cancels requests that are still loading.
  for (const queryKey of SHARED_KEYS) client.removeQueries({ queryKey });
}

/** Use this for every ranking, search, staffing or projects request that isn't a query, so a refusal clears the page. */
export async function watchAccess<T>(
  client: QueryClient,
  request: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (!signal?.aborted) reportFailure(client, error);
    throw error;
  }
}

/**
 * If any ranking, search, staffing or projects request is refused access, this removes everything inside it, including
 * unsaved work, and clears what was cached. Only Try again can bring it back. That makes
 * a new request, shows none of its data, then starts the view again from nothing.
 */
export function AccessBoundary({
  subject,
  note,
  children,
}: {
  /** What it shows, such as "this project". Never anyone's name. */
  subject: string;
  /** Anything else to say once it's cleared. */
  note?: string;
  children: ReactNode;
}) {
  const { queryClient, rpc } = usePrivateApi();
  const losses = lossesFor(queryClient);
  const count = useSyncExternalStore(losses.subscribe, () => losses.count);
  const [seen, setSeen] = useState(count);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const isLost = count !== seen;

  // What had focus may be gone, so don't leave keyboard users lost.
  const wasLost = useRef(isLost);
  useEffect(() => {
    if (wasLost.current !== isLost && document.activeElement === document.body) {
      box.current?.focus();
    }
    wasLost.current = isLost;
  }, [isLost]);

  async function retry() {
    // If access is refused again while this runs, the count changes and nothing comes back.
    const from = losses.count;
    setProblem(null);
    try {
      await watchAccess(queryClient, rpc.matching.listProjects.query());
      setSeen(from);
    } catch (error) {
      if (failureKind(error) !== 'forbidden') {
        setProblem(`We couldn't check your access. ${describeProblem(error).message}`);
      }
    }
  }

  return (
    <div ref={box} tabIndex={-1} className="min-w-0">
      {isLost ? (
        <div role="alert">
          <NoAccess subject={subject} action={<Button onClick={retry}>Try again</Button>} />
          {note && <p>{note}</p>}
          {problem && <p>{problem}</p>}
        </div>
      ) : (
        children
      )}
    </div>
  );
}

export function NoAccess({ subject, action }: { subject: string; action?: ReactNode }) {
  return (
    <EmptyState
      title="You don't have access to this"
      description={`Your account can't open ${subject}. If you think it should, ask the team who looks after access.`}
      action={action}
    />
  );
}
