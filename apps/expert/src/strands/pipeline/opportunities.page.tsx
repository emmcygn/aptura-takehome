import {
  Button,
  ButtonLink,
  CardSkeleton,
  EmptyState,
  ErrorState,
  formatPay,
  Loading,
} from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePrivateApi } from '../../router';
import { AccessGate, privateQuery } from './access';
import { formatMinutes, problemText } from './application-text';
import { PageSlot } from '../../slots';
import { Requirements } from './listing-terms';

type Cursor = { publishedAt: string; id: string };

/** One page of jobs, followed by the next page once it is asked for. */
function JobsPage({
  cursor,
  focusFirst = false,
  onSettled,
}: {
  cursor: Cursor | null;
  focusFirst?: boolean;
  onSettled?: () => void;
}) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const [showNext, setShowNext] = useState(false);
  const page = useQuery(
    privateQuery(scope, cache, ['pipeline', 'jobs', cursor], (rpc, signal) =>
      rpc.jobs.list.query(cursor === null ? {} : { cursor }, { signal }),
    ),
  );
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
  const settled = loaded || page.isError;
  useEffect(() => {
    if (settled) onSettled?.();
  }, [settled, onSettled]);
  if (page.data === undefined) {
    return page.isError ? (
      <ErrorState
        title="Could not load opportunities"
        message={problemText(page.error)}
        onRetry={() => page.refetch()}
      />
    ) : (
      <Loading label="Loading opportunities…">
        <CardSkeleton />
      </Loading>
    );
  }
  const { jobs, nextCursor } = page.data;
  if (jobs.length === 0 && cursor === null) {
    return (
      <EmptyState
        title="No open projects right now."
        description="New projects in your field show up here as soon as they open."
        titleAs="p"
      />
    );
  }
  return (
    <>
      <ul
        ref={list}
        role="list"
        className="flex min-w-0 flex-col divide-y divide-line rounded-xl border border-line"
      >
        {jobs.map((job) => (
          <li
            key={job.id}
            className="flex min-w-0 flex-col gap-4 px-card py-5 sm:flex-row sm:items-start sm:justify-between"
          >
            <div className="flex min-w-0 flex-col gap-2">
              <h2 className="font-heading text-[1.625rem] leading-tight tracking-[-0.01em] wrap-anywhere">
                {job.title}
              </h2>
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-[0.8125rem] text-ink-muted">
                <span className="font-medium text-ink">{formatPay(job.pay)}</span>
                <span>Time to complete: {formatMinutes(job.totalMinutes)}</span>
              </p>
              <Requirements items={job.requirements} />
            </div>
            <ButtonLink
              className="self-start"
              href={`/opportunities/${job.id}`}
              aria-label={`View ${job.title}`}
            >
              View job
            </ButtonLink>
          </li>
        ))}
      </ul>
      {nextCursor !== null &&
        (showNext ? (
          <JobsPage cursor={nextCursor} focusFirst />
        ) : (
          <Button className="self-start" onClick={() => setShowNext(true)}>
            Show more jobs
          </Button>
        ))}
    </>
  );
}

export default function Page() {
  const [jobsAnswered, setJobsAnswered] = useState(false);
  const markAnswered = useCallback(() => setJobsAnswered(true), []);
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-5">
      {/* Voice taken from aptura.ai/experts: short, plain, direct. */}
      <div className="flex flex-col gap-1" data-testid="opportunities-intro">
        <p className="font-heading text-xl">Your judgment is what makes AI better.</p>
        <p className="text-ink-muted">
          Projects that train and evaluate AI in finance, healthcare and legal. Pick one that fits
          your week. Pay depends on the project, and you’ll see it before you start.
        </p>
      </div>
      <PageSlot name="opportunities" params={jobsAnswered ? { after: 'jobs' } : {}} />
      <AccessGate
        title="Could not load opportunities"
        message="You can no longer see these jobs. Try again to load them."
      >
        <JobsPage cursor={null} onSettled={markAnswered} />
      </AccessGate>
    </div>
  );
}
