import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  formatAmount,
  formatPay,
  Input,
  Loading,
  TextSkeleton,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';

type Row = Awaited<ReturnType<ApiScope['rpc']['payouts']['assignments']['query']>>[number];
type PayoutRow = Row['payouts'][number];

const PAYOUT_TONES = {
  queued: 'neutral',
  processing: 'info',
  paid: 'success',
  returned: 'danger',
  failed: 'warning',
} as const;
const PAYOUT_LABELS = {
  queued: 'Queued',
  processing: 'Processing',
  paid: 'Paid',
  returned: 'Returned',
  failed: 'Failed',
} as const;
const READINESS = {
  not_started: { tone: 'neutral', label: 'No payout details' },
  pending: { tone: 'warning', label: 'Setup started' },
  ready: { tone: 'success', label: 'Payout ready' },
  needs_attention: { tone: 'danger', label: 'Needs attention' },
} as const;
const FAILURES: Record<string, string> = {
  account_returned: 'the bank sent it back',
  recipient_incomplete: 'no payout details yet',
  provider_rejected: 'the provider refused it',
};

/** Ops: payout status per assignment, mark work complete, retry failed payouts. */
export default function PayoutsPage() {
  const scope = usePrivateApi();
  const list = useQuery({
    ...scope.query(['payouts', 'assignments'], (rpc, signal) =>
      rpc.payouts.assignments.query(undefined, { signal }),
    ),
    refetchInterval: (query) =>
      query.state.data?.some((row) =>
        row.payouts.some(
          ({ payoutStatus }) => payoutStatus === 'queued' || payoutStatus === 'processing',
        ),
      )
        ? 2_000
        : false,
  });
  if (list.isError) {
    return (
      <ErrorState
        title="Could not load payouts"
        message={describeProblem(list.error).message}
        onRetry={() => list.refetch()}
      />
    );
  }
  if (list.data === undefined) {
    return (
      <Loading label="Loading payouts…">
        <TextSkeleton />
      </Loading>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="max-w-prose">
        Marking work complete writes a self-billing invoice and pays it through the payout provider
        (a practice provider here: no real money moves). The expert gets a &ldquo;You&apos;ve been
        paid&rdquo; email.
      </p>
      {list.data.length === 0 ? (
        <EmptyState title="No assignments yet" titleAs="p" />
      ) : (
        <ul className="flex flex-col gap-3">
          {list.data.map((row) => (
            <li key={row.assignmentId}>
              <AssignmentCard row={row} onChanged={() => void list.refetch()} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AssignmentCard({ row, onChanged }: { row: Row; onChanged: () => void }) {
  const scope = usePrivateApi();
  const [quantity, setQuantity] = useState('7.5');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const readiness = READINESS[row.payoutReadiness];
  const nextRef = `deliverable_${row.payouts.length + 1}`;
  const hasTerms = row.rateMinor !== null && row.currency !== null && row.rateUnit !== null;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      onChanged();
    } catch (error) {
      setProblem(describeProblem(error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <section
        className="flex flex-col gap-3"
        aria-label={`${row.expertName} on ${row.projectName}`}
        data-testid="payout-assignment"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-heading text-lg">{row.expertName}</h2>
          <span className="text-ink-muted">· {row.projectName}</span>
          <Badge tone={readiness.tone}>{readiness.label}</Badge>
          {row.assignmentStatus !== 'active' && <Badge>{row.assignmentStatus}</Badge>}
        </div>
        <p className="text-sm text-ink-muted">
          {hasTerms
            ? formatPay({
                rateMinor: row.rateMinor!,
                currency: row.currency!,
                rateUnit: row.rateUnit!,
              })
            : 'No agreed pay terms'}
        </p>
        {row.payouts.length > 0 && (
          <ul className="flex flex-col gap-1">
            {row.payouts.map((payout) => (
              <PayoutLine
                key={payout.payoutId}
                payout={payout}
                busy={busy}
                onRetry={() =>
                  run(() => scope.rpc.payouts.retry.mutate({ payoutId: payout.payoutId }))
                }
              />
            ))}
          </ul>
        )}
        {hasTerms && row.assignmentStatus !== 'removed' && (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run(() =>
                scope.rpc.payouts.completeWork.mutate({
                  assignmentId: row.assignmentId,
                  workRef: nextRef,
                  quantity: Number(quantity),
                  description: `${row.projectName}: ${nextRef.replace('_', ' ')}`,
                }),
              );
            }}
          >
            {row.rateUnit !== 'fixed' && (
              <Field label={row.rateUnit === 'hour' ? 'Hours' : 'Quantity'} className="w-28">
                <Input
                  inputMode="decimal"
                  value={quantity}
                  onChange={(event) => setQuantity(event.target.value)}
                />
              </Field>
            )}
            <Button type="submit" variant="primary" disabled={busy}>
              Mark {nextRef.replace('_', ' ')} complete and pay
            </Button>
          </form>
        )}
        {problem !== null && <p role="alert">{problem}</p>}
      </section>
    </Card>
  );
}

function PayoutLine({
  payout,
  busy,
  onRetry,
}: {
  payout: PayoutRow;
  busy: boolean;
  onRetry: () => void;
}) {
  const failed = payout.payoutStatus === 'returned' || payout.payoutStatus === 'failed';
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">{payout.number}</span>
      <span>{formatAmount(payout.totalMinor, payout.currency)}</span>
      <Badge tone={PAYOUT_TONES[payout.payoutStatus]}>{PAYOUT_LABELS[payout.payoutStatus]}</Badge>
      {payout.attempt > 1 && <span className="text-ink-muted">attempt {payout.attempt}</span>}
      {failed && payout.failureCode !== null && (
        <span className="text-ink-muted">
          ({FAILURES[payout.failureCode] ?? payout.failureCode})
        </span>
      )}
      {failed && (
        <Button size="sm" onClick={onRetry} disabled={busy}>
          Retry failed payout
        </Button>
      )}
    </li>
  );
}
