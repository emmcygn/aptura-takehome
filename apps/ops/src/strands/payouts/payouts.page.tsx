import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  formatAmount,
  formatPay,
  Input,
  Loading,
  PracticeNotice,
  Select,
  TextSkeleton,
  useToast,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import type { ApiScope } from '../../trpc';

type PageData = Awaited<ReturnType<ApiScope['rpc']['payouts']['page']['query']>>;
type Row = PageData['rows'][number];
type PayoutRow = Row['payouts'][number];
type PayState = keyof PageData['counts'];
interface Filter {
  status?: PayState;
  projectId?: string;
  country?: string;
  currency?: string;
  from?: string;
  to?: string;
}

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
/** Filter chips, in the order ops works through them. */
const STATES: readonly { value: PayState; label: string }[] = [
  { value: 'ready', label: 'Ready to pay' },
  { value: 'failed', label: 'Failed or returned' },
  { value: 'needs_setup', label: 'Waiting on expert setup' },
  { value: 'in_flight', label: 'On the way' },
  { value: 'paid', label: 'Paid' },
  { value: 'no_terms', label: 'No pay terms' },
  { value: 'closed', label: 'Removed' },
];

/** The practice-provider notice (F12). The expert Payments page has its own. */
export function PracticeProviderNotice() {
  return (
    <PracticeNotice lead="Practice provider: no real money moves.">
      Every payout here goes to a made-up account. In production, a payout provider such as Trolley
      or Stripe Connect sends the money and holds the bank details, so we never see them (see{' '}
      <code>docs/payouts.md</code>).
    </PracticeNotice>
  );
}

function clean(filter: Filter): Filter {
  return Object.fromEntries(
    Object.entries(filter).filter(([, value]) => value !== undefined && value !== ''),
  ) as Filter;
}

/** Ops: payouts per assignment, 50 per page, with filters, totals and "Pay all ready". */
export default function PayoutsPage() {
  const scope = usePrivateApi();
  const [filter, setFilter] = useState<Filter>({});
  const [page, setPage] = useState(1);
  const applied = clean(filter);
  const list = useQuery({
    ...scope.query(['payouts', 'page', applied, page], (rpc, signal) =>
      rpc.payouts.page.query({ filter: applied, page }, { signal }),
    ),
    placeholderData: (previous) => previous,
    refetchInterval: (query) => ((query.state.data?.counts.in_flight ?? 0) > 0 ? 3_000 : false),
  });
  const change = (next: Filter) => {
    setFilter(next);
    setPage(1);
  };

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
  const data = list.data;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PracticeProviderNotice />
      <p className="max-w-prose">
        Marking work complete writes a self-billing invoice and pays it through the payout provider.
        The expert gets a &ldquo;You&apos;ve been paid&rdquo; email.
      </p>

      <Filters data={data} filter={filter} onChange={change} />
      <Totals data={data} />
      <PayAllReady
        filter={applied}
        ready={data.counts.ready}
        onQueued={() => void list.refetch()}
      />

      {data.rows.length === 0 ? (
        <EmptyState title="No assignments match these filters" titleAs="p" />
      ) : (
        <ul className="flex flex-col gap-3">
          {data.rows.map((row) => (
            <li key={row.assignmentId}>
              <AssignmentCard row={row} onChanged={() => void list.refetch()} />
            </li>
          ))}
        </ul>
      )}
      <nav aria-label="Pages" className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          Previous
        </Button>
        <span className="text-sm" aria-live="polite">
          Page {data.page} of {data.pages} · {data.total} assignments
        </span>
        <Button size="sm" disabled={page >= data.pages} onClick={() => setPage(page + 1)}>
          Next
        </Button>
      </nav>
    </div>
  );
}

function Filters({
  data,
  filter,
  onChange,
}: {
  data: PageData;
  filter: Filter;
  onChange: (filter: Filter) => void;
}) {
  return (
    <section aria-label="Filters" className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Status">
        <Button
          size="sm"
          variant={filter.status === undefined ? 'primary' : 'secondary'}
          aria-pressed={filter.status === undefined}
          onClick={() => onChange({ ...filter, status: undefined })}
        >
          All
        </Button>
        {STATES.map(({ value, label }) => (
          <Button
            key={value}
            size="sm"
            variant={filter.status === value ? 'primary' : 'secondary'}
            aria-pressed={filter.status === value}
            onClick={() => onChange({ ...filter, status: value })}
          >
            {label} ({data.counts[value]})
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Project" className="w-64">
          <Select
            value={filter.projectId ?? ''}
            onChange={(event) => onChange({ ...filter, projectId: event.target.value })}
            options={[
              { value: '', label: 'All projects' },
              ...data.options.projects.map(({ id, name }) => ({ value: id, label: name })),
            ]}
          />
        </Field>
        <Field label="Country" className="w-32">
          <Select
            value={filter.country ?? ''}
            onChange={(event) => onChange({ ...filter, country: event.target.value })}
            options={[
              { value: '', label: 'All' },
              ...data.options.countries.map((value) => ({ value, label: value })),
            ]}
          />
        </Field>
        <Field label="Currency" className="w-32">
          <Select
            value={filter.currency ?? ''}
            onChange={(event) => onChange({ ...filter, currency: event.target.value })}
            options={[
              { value: '', label: 'All' },
              ...data.options.currencies.map((value) => ({ value, label: value })),
            ]}
          />
        </Field>
        <Field label="Assigned from" className="w-40">
          <Input
            type="date"
            value={filter.from ?? ''}
            onChange={(event) => onChange({ ...filter, from: event.target.value })}
          />
        </Field>
        <Field label="Assigned to" className="w-40">
          <Input
            type="date"
            value={filter.to ?? ''}
            onChange={(event) => onChange({ ...filter, to: event.target.value })}
          />
        </Field>
      </div>
    </section>
  );
}

function Totals({ data }: { data: PageData }) {
  if (data.totals.length === 0) return null;
  return (
    <Card title="Totals for these filters">
      <table className="w-full text-sm" aria-label="Totals per currency">
        <thead>
          <tr className="text-left text-ink-muted">
            <th scope="col">Currency</th>
            <th scope="col">Paid</th>
            <th scope="col">On the way</th>
            <th scope="col">Failed or returned</th>
            <th scope="col">Payouts</th>
          </tr>
        </thead>
        <tbody>
          {data.totals.map((row) => (
            <tr key={row.currency}>
              <th scope="row" className="text-left">
                {row.currency}
              </th>
              <td>{formatAmount(row.paidMinor, row.currency)}</td>
              <td>{formatAmount(row.inFlightMinor, row.currency)}</td>
              <td>{formatAmount(row.failedMinor, row.currency)}</td>
              <td>{row.payouts}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function newBatchId(): string {
  return crypto.randomUUID();
}

/** "Pay all ready" for the current filter: confirm with the count and totals, then queue. */
function PayAllReady({
  filter,
  ready,
  onQueued,
}: {
  filter: Filter;
  ready: number;
  onQueued: () => void;
}) {
  const scope = usePrivateApi();
  const toast = useToast();
  const [quantity, setQuantity] = useState('1');
  const [open, setOpen] = useState(false);
  // One batch ID per dialog: a double click or a retry queues the same batch.
  const [batchId, setBatchId] = useState(newBatchId);
  const amount = Number(quantity);
  const validQuantity = Number.isFinite(amount) && amount > 0 && amount <= 10_000;
  const preview = useQuery({
    ...scope.query(['payouts', 'readyPreview', filter, amount], (rpc, signal) =>
      rpc.payouts.readyPreview.query({ filter, quantity: amount }, { signal }),
    ),
    enabled: open && validQuantity,
  });
  const totals =
    preview.data?.totals
      .map(({ currency, totalMinor }) => formatAmount(totalMinor, currency))
      .join(' + ') ?? '…';

  return (
    <section aria-label="Pay all ready" className="flex flex-wrap items-end gap-2">
      <Field
        label="Units per assignment"
        hint="Hours, days or tasks, at each agreed rate"
        className="w-48"
      >
        <Input
          inputMode="decimal"
          value={quantity}
          onChange={(event) => setQuantity(event.target.value)}
        />
      </Field>
      <Button
        variant="primary"
        disabled={ready === 0 || !validQuantity}
        onClick={() => {
          setBatchId(newBatchId());
          setOpen(true);
        }}
      >
        Pay all ready ({ready})
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Pay all ready assignments?"
        description={
          preview.data === undefined ? (
            'Counting…'
          ) : (
            <>
              This queues {preview.data.count} payout{preview.data.count === 1 ? '' : 's'} for{' '}
              {totals}: {quantity} unit{amount === 1 ? '' : 's'} each at the agreed rate. Each
              assignment is paid once, even if you click twice. Practice provider: no real money
              moves.
            </>
          )
        }
        confirmLabel={
          preview.data === undefined ? 'Pay all ready' : `Pay ${preview.data.count} now`
        }
        onConfirm={async () => {
          const result = await scope.rpc.payouts.payAllReady.mutate({
            filter,
            quantity: amount,
            batchId,
          });
          toast({
            tone: 'success',
            title: `${result.queued} payout${result.queued === 1 ? '' : 's'} queued`,
          });
          onQueued();
        }}
        getErrorMessage={(error) => describeProblem(error).message}
      />
    </section>
  );
}

function AssignmentCard({ row, onChanged }: { row: Row; onChanged: () => void }) {
  const scope = usePrivateApi();
  const [quantity, setQuantity] = useState('7.5');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const readiness = READINESS[row.payoutReadiness];
  const nextRef = `deliverable_${row.payouts.filter(({ workRef }) => workRef.startsWith('deliverable_')).length + 1}`;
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
