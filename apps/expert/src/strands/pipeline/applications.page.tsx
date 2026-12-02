import {
  Button,
  ButtonLink,
  CardSkeleton,
  EmptyState,
  ErrorState,
  Loading,
  StatusBadge,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { AccessGate, privateQuery } from './access';
import { applicationsKey, nextText, problemText } from './application-text';
import { useRefreshOnFocus } from './use-refresh';

type Cursor = { createdAt: string; id: string };

/** One page of applications, followed by the next page once it is asked for. */
function ApplicationsPage({
  cursor,
  focusFirst = false,
}: {
  cursor: Cursor | null;
  focusFirst?: boolean;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const [showNext, setShowNext] = useState(false);
  const page = useQuery(
    privateQuery(scope, cache, [...applicationsKey, cursor], (rpc, signal) =>
      rpc.applications.mine.query(cursor === null ? {} : { cursor }, { signal }),
    ),
  );
  useRefreshOnFocus(() => void page.refetch());
  // After Show more, the button that was focused is gone. Move focus to the new results.
  const list = useRef<HTMLUListElement>(null);
  const loaded = page.data !== undefined;
  const focusDone = useRef(false);
  useEffect(() => {
    // Once only, and only if the person has not moved focus themselves while this loaded.
    if (!focusFirst || !loaded || focusDone.current) return;
    focusDone.current = true;
    const active = document.activeElement;
    if (active === null || active === document.body) list.current?.querySelector('a')?.focus();
  }, [focusFirst, loaded]);
  if (page.data === undefined) {
    return page.isError ? (
      <ErrorState
        title="Could not load your applications"
        message={problemText(page.error)}
        onRetry={() => page.refetch()}
      />
    ) : (
      <Loading label="Loading your applications…">
        <CardSkeleton />
      </Loading>
    );
  }
  const { applications, nextCursor } = page.data;
  if (applications.length === 0 && cursor === null) {
    return (
      <EmptyState
        title="Your applications will appear here."
        titleAs="p"
        action={
          <ButtonLink variant="primary" href="/opportunities">
            Find a job
          </ButtonLink>
        }
      />
    );
  }
  return (
    <>
      {page.isError && <p role="alert">We could not check for changes. This may be out of date.</p>}
      <ul
        ref={list}
        role="list"
        className="flex min-w-0 flex-col divide-y divide-line rounded-xl border border-line"
      >
        {applications.map(({ id, jobTitle, status, next, quizAvailable }) => (
          <li
            key={id}
            className="flex min-w-0 flex-col gap-4 px-card py-5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <h2 className="font-heading text-[1.5rem] leading-tight tracking-[-0.01em] wrap-anywhere">
                  {jobTitle}
                </h2>
                <StatusBadge status={status} audience="expert" />
              </div>
              <p className="text-ink-muted">{nextText(next, quizAvailable)}</p>
            </div>
            <ButtonLink
              className="self-start sm:self-center"
              href={`/applications/${id}`}
              aria-label={`Open your application for ${jobTitle}`}
            >
              Open application
            </ButtonLink>
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showNext ? (
          <ApplicationsPage cursor={nextCursor} focusFirst />
        ) : (
          <Button className="self-start" onClick={() => setShowNext(true)}>
            Show more applications
          </Button>
        ))}
    </>
  );
}

export default function Page({ params }: PageProps) {
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      <PageSlot name="applications" params={params} />
      {/* One gate for every page of the list, so losing access on any of them hides them all. */}
      <AccessGate
        title="Could not load your applications"
        message="You can no longer see these applications."
      >
        <ApplicationsPage cursor={null} />
      </AccessGate>
    </div>
  );
}
