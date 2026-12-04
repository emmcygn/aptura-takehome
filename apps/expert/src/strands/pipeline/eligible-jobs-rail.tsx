import {
  Badge,
  ButtonLink,
  CardSkeleton,
  ErrorState,
  formatAmount,
  formatPay,
  Loading,
  TextLink,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { problemText } from './application-text';

const TAGS: Record<string, string> = { invited: 'Invited', open: 'Open', pool: 'Pool' };
const RATE_UNITS = ['hour', 'task', 'case'] as const;
const isRateUnit = (value: string | null): value is (typeof RATE_UNITS)[number] =>
  RATE_UNITS.some((unit) => unit === value);

export function EligibleJobsRail() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const jobs = useQuery(
    scope.query(['expert-home', accountId, 'eligible'], (rpc, signal) =>
      rpc.jobs.eligible.query(undefined, { signal }),
    ),
  );
  if (jobs.data == null) {
    return jobs.isError ? (
      <ErrorState
        title="Could not load open jobs"
        message={problemText(jobs.error)}
        onRetry={() => jobs.refetch()}
      />
    ) : (
      <Loading label="Loading open jobs…">
        <CardSkeleton />
      </Loading>
    );
  }
  return (
    <section
      aria-labelledby="eligible-jobs-heading"
      className="flex min-w-0 flex-col gap-3 lg:sticky lg:top-20"
    >
      <h2 id="eligible-jobs-heading" className="font-heading text-2xl">
        Open to you ({jobs.data.jobs.length})
      </h2>
      {jobs.data.jobs.length === 0 ? (
        <p className="text-ink-muted">New jobs that match your experience will appear here.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {jobs.data.jobs.slice(0, 5).map((job) => {
            const rateMinor =
              job.invitationId === null ? job.rateMaxMinor : job.invitationRateMinor;
            const currency = job.invitationId === null ? job.rateCurrency : job.invitationCurrency;
            return (
              <li key={job.id} className="rounded-xl border border-line bg-canvas p-card">
                <div className="mb-2">
                  <Badge tone={job.tag === 'invited' ? 'info' : 'neutral'}>{TAGS[job.tag]}</Badge>
                </div>
                <h3 className="font-heading text-xl leading-tight wrap-anywhere">{job.title}</h3>
                <div className="mt-2 flex flex-col gap-1 text-sm text-ink-muted">
                  <p className="font-medium text-ink">
                    {rateMinor === null || currency === null || !isRateUnit(job.rateUnit)
                      ? 'Pay confirmed in your offer'
                      : formatPay({ rateMinor, currency, rateUnit: job.rateUnit })}
                  </p>
                  {job.expectedUnits !== null && (
                    <p>
                      ~{job.expectedUnits} {job.rateUnit === 'hour' ? 'hours' : job.rateUnit + 's'}
                    </p>
                  )}
                  <p className="font-medium text-ink">
                    {job.estimateMinor !== null && job.estimateCurrency !== null
                      ? `up to ${formatAmount(job.estimateMinor, job.estimateCurrency)}`
                      : 'Paid per task'}
                  </p>
                  {job.targetPassRatePct !== null && (
                    <p>About {job.targetPassRatePct} in 100 pass</p>
                  )}
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <ButtonLink href={`/opportunities/${job.id}`}>View</ButtonLink>
                  <ButtonLink variant="secondary" href={`/opportunities/${job.id}/practice`}>
                    Practice first
                  </ButtonLink>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <TextLink href="/opportunities">See all opportunities</TextLink>
    </section>
  );
}
