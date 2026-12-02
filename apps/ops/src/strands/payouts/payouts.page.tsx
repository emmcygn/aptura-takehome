import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  formatAmount,
  formatDate,
  formatPay,
  Input,
  Loading,
  Select,
  TextSkeleton,
  useToast,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { describeProblem } from '../../problems';
import { ProviderNotice } from '../../provider-modes';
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

/** The practice-provider notice (F12, C21): only while payouts are a stand-in. */
export function PracticeProviderNotice() {
  return (
    <ProviderNotice kind="payouts" lead="Practice provider: no real money moves.">
      Every payout here goes to a made-up account. In production, a payout provider such as Trolley
      or Stripe Connect sends the money and holds the bank details, so we never see them (see{' '}
      <code>docs/payouts.md</code>).
    </ProviderNotice>
  );
}

const UTC = { timeZone: 'UTC' } as const;

/** Above this, in major units of the payout's currency, a second person should approve. */
const SECOND_APPROVER_MAJOR = 1_000;

function minorDigits(currency: string): number {
  return (
    new Intl.NumberFormat('en-GB', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** Same rule as the API's `needsSecondApprover`: shown only; real four-eyes is structural. */
function overApproverLimit(amountMinor: number, currency: string): boolean {
  return amountMinor > SECOND_APPROVER_MAJOR * 10 ** minorDigits(currency);
}

function SecondApproverFlag() {
  return <Badge tone="warning">Needs second approver</Badge>;
}

/** The exact text ops types to confirm a batch: each currency's total, in plain digits. */
function typedTotal(totals: readonly { currency: string; totalMinor: number }[]): string {
  return totals
    .map(
      ({ currency, totalMinor }) =>
        `${currency} ${(totalMinor / 10 ** minorDigits(currency)).toFixed(minorDigits(currency))}`,
    )
    .join(' + ');
}

/** Spaces, commas and case don't matter; every digit does. */
const sameTotal = (typed: string, expected: string) =>
  typed.replace(/[\s,]/g, '').toUpperCase() === expected.replace(/[\s,]/g, '').toUpperCase();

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
        Marking work complete writes an invoice and pays it through the payout provider. The expert
        gets a &ldquo;You&apos;ve been paid&rdquo; email. Bulk pay bills only approved work items
        (submitted tasks ops has reviewed), each one once.
      </p>

      <Filters data={data} filter={filter} onChange={change} />
      <Totals data={data} />
      <PayApprovedWork filter={applied} onQueued={() => void list.refetch()} />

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
      <p className="mb-2 text-sm text-ink-muted">
        In each expert&apos;s agreed currency. No conversion.
      </p>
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

/**
 * Bulk pay for the current filter (C17–C20, C49): preview every approved work item, then
 * type the exact total to confirm. The server pays only if the batch still matches the
 * preview's hash.
 */
function PayApprovedWork({ filter, onQueued }: { filter: Filter; onQueued: () => void }) {
  const scope = usePrivateApi();
  const toast = useToast();
  // No default: ops says how many hours or days each item took (C17).
  const [quantity, setQuantity] = useState('');
  const [asked, setAsked] = useState<{ filter: Filter; quantity: number } | null>(null);
  const [open, setOpen] = useState(false);
  // One batch ID per dialog: a double click or a retry queues the same batch.
  const [batchId, setBatchId] = useState(newBatchId);
  const amount = Number(quantity);
  const validQuantity =
    quantity.trim() !== '' && Number.isFinite(amount) && amount > 0 && amount <= 10_000;
  const preview = useQuery({
    ...scope.query(['payouts', 'readyPreview', asked], (rpc, signal) =>
      rpc.payouts.readyPreview.query(asked!, { signal }),
    ),
    enabled: asked !== null,
  });
  // A preview for other filters or another quantity is no longer what would be paid.
  const current =
    asked !== null &&
    JSON.stringify(asked.filter) === JSON.stringify(filter) &&
    asked.quantity === amount;
  const data = current ? preview.data : undefined;
  const expected = data === undefined ? '' : typedTotal(data.totals);

  return (
    <section aria-label="Pay approved work" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field
          label="Hours or days per item"
          hint="For hourly and daily rates. Task and case rates pay one unit per item."
          className="w-56"
        >
          <Input
            inputMode="decimal"
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </Field>
        <Button disabled={!validQuantity} onClick={() => setAsked({ filter, quantity: amount })}>
          Preview approved work
        </Button>
      </div>
      {current && preview.isError && <p role="alert">{describeProblem(preview.error).message}</p>}
      {data !== undefined && (
        <Card title="Preview: what would be paid">
          {data.count === 0 ? (
            <p>No approved, unpaid work items match these filters.</p>
          ) : (
            <div className="flex flex-col gap-3">
              <p>
                {data.count} item{data.count === 1 ? '' : 's'} for{' '}
                {data.totals
                  .map(({ currency, totalMinor }) => formatAmount(totalMinor, currency))
                  .join(' + ')}
                . In each expert&apos;s agreed currency. No conversion.
                {data.remaining > 0 &&
                  ` ${data.remaining} more wait: one batch pays at most ${data.max}, so pay again after this one.`}
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm" aria-label="Work items to pay">
                  <thead>
                    <tr className="text-left text-ink-muted">
                      <th scope="col">Expert</th>
                      <th scope="col">Project</th>
                      <th scope="col">Work item</th>
                      <th scope="col">Units</th>
                      <th scope="col">Amount</th>
                      <th scope="col">Last paid on</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((item) => (
                      <tr key={item.itemId}>
                        <th scope="row" className="text-left font-normal">
                          {item.expertName}
                        </th>
                        <td>{item.projectName}</td>
                        <td>
                          {item.taskRef}
                          {item.submittedAt !== null && ` (${formatDate(item.submittedAt, UTC)})`}
                        </td>
                        <td>
                          {item.quantity} {item.rateUnit}
                        </td>
                        <td>
                          {formatAmount(item.amountMinor, item.currency)}{' '}
                          {item.needsSecondApprover && <SecondApproverFlag />}
                        </td>
                        <td>
                          {item.lastPaidAt === null ? 'Never' : formatDate(item.lastPaidAt, UTC)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <Button
                  variant="primary"
                  onClick={() => {
                    setBatchId(newBatchId());
                    setOpen(true);
                  }}
                >
                  Pay {data.count} item{data.count === 1 ? '' : 's'}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}
      {data !== undefined && (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={`Pay ${data.count} approved work item${data.count === 1 ? '' : 's'}?`}
          description={`This pays ${expected}: each item once, as previewed. If anything changed since the preview, nothing is paid. Practice provider: no real money moves.`}
          reason={{
            label: `Type the total to confirm: ${expected}`,
            required: true,
            requiredMessage: 'Type the total exactly as shown.',
          }}
          confirmLabel={`Pay ${data.count} now`}
          onConfirm={async (typed) => {
            if (!sameTotal(typed, expected)) {
              throw new Error(`That total doesn't match. Type ${expected} exactly.`);
            }
            const result = await scope.rpc.payouts.payAllReady.mutate({
              filter,
              quantity: amount,
              batchId,
              previewHash: data.previewHash,
            });
            toast({
              tone: 'success',
              title: `${result.queued} payout${result.queued === 1 ? '' : 's'} queued`,
            });
            setAsked(null);
            onQueued();
          }}
          getErrorMessage={(error) =>
            error instanceof Error && error.message.startsWith('That total')
              ? error.message
              : describeProblem(error).message
          }
        />
      )}
    </section>
  );
}

function AssignmentCard({ row, onChanged }: { row: Row; onChanged: () => void }) {
  const scope = usePrivateApi();
  // No default amount (C17): ops says what was delivered and how much.
  const [quantity, setQuantity] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const readiness = READINESS[row.payoutReadiness];
  const nextRef = `deliverable_${row.payouts.filter(({ workRef }) => workRef.startsWith('deliverable_')).length + 1}`;
  const hasTerms = row.rateMinor !== null && row.currency !== null && row.rateUnit !== null;
  const units = row.rateUnit === 'fixed' ? 1 : Number(quantity);
  const validUnits =
    row.rateUnit === 'fixed' || (quantity.trim() !== '' && units > 0 && units <= 10_000);
  const estimate = hasTerms && validUnits ? Math.round(row.rateMinor! * units) : null;
  const lastPaid = row.payouts
    .filter(({ payoutStatus }) => payoutStatus === 'paid')
    .map(({ issuedAt }) => issuedAt)
    .at(-1);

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
          {' · '}
          {lastPaid === undefined ? 'Never paid' : `Last paid on ${formatDate(lastPaid, UTC)}`}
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
              if (!validUnits || description.trim() === '') {
                setProblem('Enter what was delivered and, for hourly or daily rates, how much.');
                return;
              }
              void run(() =>
                scope.rpc.payouts.completeWork.mutate({
                  assignmentId: row.assignmentId,
                  workRef: nextRef,
                  quantity: units,
                  description: `${row.projectName} – ${description.trim()}`.slice(0, 200),
                }),
              );
            }}
          >
            <Field
              label="What was delivered"
              hint="Which work, for which period"
              className="min-w-64 flex-1"
            >
              <Input
                value={description}
                maxLength={150}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            {row.rateUnit !== 'fixed' && (
              <Field label={row.rateUnit === 'hour' ? 'Hours' : 'Quantity'} className="w-28">
                <Input
                  inputMode="decimal"
                  value={quantity}
                  onChange={(event) => setQuantity(event.target.value)}
                />
              </Field>
            )}
            <p className="w-full text-sm text-ink-muted">
              {estimate !== null && `Total ${formatAmount(estimate, row.currency!)}. `}
              VAT: not charged (practice).{' '}
              {estimate !== null && overApproverLimit(estimate, row.currency!) && (
                <SecondApproverFlag />
              )}
            </p>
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
