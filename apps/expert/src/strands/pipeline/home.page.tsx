import { ButtonLink, CardSkeleton, ErrorState, formatPay, Loading, TextLink } from '@aptura/ui';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { usePrivateApi } from '../../router';
import { PageSlot } from '../../slots';
import { AccessGate, privateQuery } from './access';
import { formatMinutes, problemText } from './application-text';

/** How many open projects Home shows before "See all opportunities". */
const PREVIEW = 3;

/**
 * The first few open projects. It reads the same first page as /opportunities, so going there
 * after Home needs no new request.
 */
function OpportunityPreview({ onSettled }: { onSettled: () => void }) {
  const scope = usePrivateApi();
  const cache = useQueryClient();
  const page = useQuery(
    privateQuery(scope, cache, ['pipeline', 'jobs', null], (rpc, signal) =>
      rpc.jobs.list.query({}, { signal }),
    ),
  );
  const settled = page.data !== undefined || page.isError;
  useEffect(() => {
    if (settled) onSettled();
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
  const jobs = page.data.jobs.slice(0, PREVIEW);
  if (jobs.length === 0) {
    return (
      <p className="text-ink-muted">
        No open projects right now. New projects in your field show up here as soon as they open.
      </p>
    );
  }
  return (
    <>
      <ul
        role="list"
        className="flex min-w-0 flex-col divide-y divide-line rounded-xl border border-line"
      >
        {jobs.map((job) => (
          <li
            key={job.id}
            className="flex min-w-0 flex-col gap-3 px-card py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="font-heading text-lg leading-tight wrap-anywhere">{job.title}</h3>
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-[0.8125rem] text-ink-muted">
                <span className="font-medium text-ink">{formatPay(job.pay)}</span>
                <span>Time to complete: {formatMinutes(job.totalMinutes)}</span>
              </p>
            </div>
            <ButtonLink
              className="self-start sm:self-center"
              href={`/opportunities/${job.id}`}
              aria-label={`View ${job.title}`}
            >
              View job
            </ButtonLink>
          </li>
        ))}
      </ul>
      <TextLink className="self-start" href="/opportunities">
        See all opportunities
      </TextLink>
    </>
  );
}

/**
 * Where an expert lands: what needs them now, then a few open projects. Browsing every project is
 * its own page, /opportunities.
 */
export default function Page() {
  const [jobsAnswered, setJobsAnswered] = useState(false);
  const markAnswered = useCallback(() => setJobsAnswered(true), []);
  return (
    <div className="flex w-full min-w-0 max-w-2xl flex-col gap-8">
      {/* The guided setup's hook: sends an unfinished setup to /welcome, or shows its banner. */}
      <PageSlot name="home-top" params={jobsAnswered ? { after: 'jobs' } : {}} />
      {/* Voice taken from aptura.ai/experts: short, plain, direct. */}
      <div className="flex flex-col gap-1" data-testid="home-intro">
        <p className="font-heading text-xl">Your judgment is what makes AI better.</p>
        <p className="text-ink-muted">
          Projects that train and evaluate AI in finance, healthcare and legal. Pick one that fits
          your week. Pay depends on the project, and you’ll see it before you start.
        </p>
      </div>
      {/* Its reads wait for the job list, so that list is always the first request. */}
      <PageSlot name="home" params={jobsAnswered ? { after: 'jobs' } : {}} />
      <section aria-labelledby="home-opportunities-heading" className="flex min-w-0 flex-col gap-3">
        <h2 id="home-opportunities-heading" className="font-heading text-2xl">
          Opportunities
        </h2>
        <AccessGate
          title="Could not load opportunities"
          message="You can no longer see these jobs. Try again to load them."
        >
          <OpportunityPreview onSettled={markAnswered} />
        </AccessGate>
      </section>
    </div>
  );
}
