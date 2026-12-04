import {
  Badge,
  ButtonLink,
  Card,
  CardSkeleton,
  ErrorState,
  formatAmount,
  formatPay,
  Loading,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { usePrivateAccountId, usePrivateApi } from '../../router';
import { describeProblem } from '../../problems';

const STATUS: Record<string, string> = {
  invited: 'Invited',
  open: 'Open',
  pool: 'Pool',
  in_flight: 'In progress',
  staffed: 'Staffed',
};
const RATE_UNITS = ['hour', 'day', 'task', 'case', 'fixed'] as const;
const isRateUnit = (value: string | null): value is (typeof RATE_UNITS)[number] =>
  RATE_UNITS.some((unit) => unit === value);

export const listedPotentialRows = <T extends { estimateMinor: number | null }>(rows: T[]) =>
  rows.filter(({ estimateMinor }) => estimateMinor !== null);

export default function EarningsPage() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const earnings = useQuery(
    scope.query(['expert-home', accountId, 'earnings'], (rpc, signal) =>
      rpc.experts.myEarnings.query(undefined, { signal }),
    ),
  );
  if (earnings.data === undefined) {
    return earnings.isError ? (
      <ErrorState
        title="Could not load your earnings"
        message={describeProblem(earnings.error).message}
        onRetry={() => earnings.refetch()}
      />
    ) : (
      <Loading label="Loading your earnings…">
        <CardSkeleton />
      </Loading>
    );
  }
  const { earned, onTheWay, needsAttention, potential, breakdown, primaryCurrency } = earnings.data;
  const primary = (rows: typeof earned) =>
    rows.find(({ currency }) => currency === primaryCurrency)?.minor ?? 0;
  const potentialRows = listedPotentialRows(breakdown);
  return (
    <div className="flex w-full min-w-0 max-w-5xl flex-col gap-7">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="bg-subtle">
          <p className="text-sm font-medium text-ink-muted">Earned</p>
          <p className="mt-1 font-heading text-3xl">
            {formatAmount(primary(earned), primaryCurrency)}
          </p>
          <p className="mt-1 text-sm text-ink-muted">Paid to date</p>
        </Card>
        <Card className="bg-subtle">
          <p className="text-sm font-medium text-ink-muted">On the way</p>
          <p className="mt-1 font-heading text-3xl">
            {formatAmount(primary(onTheWay), primaryCurrency)}
          </p>
          <p className="mt-1 text-sm text-ink-muted">Issued payments</p>
          {primary(needsAttention) > 0 && (
            <p className="mt-1 text-sm font-medium text-danger">
              {formatAmount(primary(needsAttention), primaryCurrency)} needs attention
            </p>
          )}
        </Card>
        <Card className="bg-subtle">
          <p className="text-sm font-medium text-ink-muted">Potential</p>
          <p className="mt-1 font-heading text-3xl">
            up to {formatAmount(primary(potential), primaryCurrency)}
          </p>
          <p className="mt-1 text-sm text-ink-muted">
            from {potentialRows.length} {potentialRows.length === 1 ? 'job' : 'jobs'} open to you
          </p>
        </Card>
      </div>
      <div className="max-w-3xl text-sm text-ink-muted">
        <p>
          Potential is an estimate from each job’s pay and expected hours. It isn’t a promise of
          work.
        </p>
        <p className="mt-1 font-medium text-ink">We pay once, when the work is complete.</p>
      </div>
      <section aria-labelledby="earnings-breakdown-heading" className="min-w-0">
        <h2 id="earnings-breakdown-heading" className="mb-3 font-heading text-2xl">
          Where your potential comes from
        </h2>
        <div className="overflow-hidden rounded-xl border border-line">
          <table className="w-full table-fixed text-left text-sm">
            <thead className="bg-subtle text-ink-muted">
              <tr>
                <th className="w-[42%] px-3 py-3 font-medium sm:w-auto">Job</th>
                <th className="w-[25%] px-2 py-3 font-medium">Status</th>
                <th className="px-2 py-3 font-medium max-sm:hidden">Pay</th>
                <th className="px-2 py-3 font-medium max-md:hidden">Hours</th>
                <th className="w-[33%] px-3 py-3 text-right font-medium sm:w-auto">Up to</th>
                <th className="px-3 py-3 text-right font-medium max-md:hidden">Pass rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {potentialRows.map((row) => (
                <tr key={row.jobId}>
                  <td className="px-3 py-3 font-medium wrap-anywhere">{row.title}</td>
                  <td className="px-2 py-3">
                    <Badge tone={row.status === 'invited' ? 'info' : 'neutral'}>
                      {STATUS[row.status] ?? row.status}
                    </Badge>
                  </td>
                  <td className="px-2 py-3 max-sm:hidden">
                    {row.rateMinor !== null && row.currency !== null && isRateUnit(row.rateUnit)
                      ? formatPay({
                          rateMinor: row.rateMinor,
                          currency: row.currency,
                          rateUnit: row.rateUnit,
                        })
                      : '—'}
                  </td>
                  <td className="px-2 py-3 max-md:hidden">
                    {row.expectedUnits === null ? '—' : `~${row.expectedUnits}`}
                  </td>
                  <td className="px-3 py-3 text-right font-medium">
                    {row.estimateMinor !== null && row.currency !== null
                      ? formatAmount(row.estimateMinor, row.currency)
                      : 'Paid per task'}
                  </td>
                  <td className="px-3 py-3 text-right max-md:hidden">
                    {row.targetPassRatePct === null ? '—' : `~${row.targetPassRatePct}%`}
                  </td>
                </tr>
              ))}
              {potentialRows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-5 text-ink-muted">
                    No estimated jobs right now.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      {earned
        .filter(({ currency }) => currency !== primaryCurrency)
        .map(({ currency, minor }) => (
          <p key={currency} className="text-sm text-ink-muted">
            Also earned: {formatAmount(minor, currency)}
          </p>
        ))}
      <section
        aria-labelledby="payments-heading"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line p-card"
      >
        <div>
          <h2 id="payments-heading" className="font-heading text-2xl">
            Payments
          </h2>
          <p className="text-ink-muted">See invoices, dates and payout status.</p>
        </div>
        <ButtonLink href="/payments">View payments</ButtonLink>
      </section>
    </div>
  );
}
