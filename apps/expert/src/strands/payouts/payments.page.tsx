import {
  Badge,
  Card,
  CardSkeleton,
  DataTable,
  EmptyState,
  ErrorState,
  formatAmount,
  formatDate,
  Loading,
  PracticeNotice,
} from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { describeProblem } from '../../problems';
import { usePrivateApi } from '../../router';
import { paymentsKey, PAYOUT_LABELS, PAYOUT_TONES, type Payment } from './payout-api';
import { WhileYouWaitCard } from './while-you-wait';

/** Self-billing invoices and the payouts for them. Refreshes while one is on its way. */
export default function PaymentsPage() {
  const scope = usePrivateApi();
  const payments = useQuery({
    ...scope.query(paymentsKey, (rpc, signal) =>
      rpc.payouts.myPayments.query(undefined, { signal }),
    ),
    refetchInterval: (query) =>
      query.state.data?.some(
        ({ payoutStatus }) => payoutStatus === 'queued' || payoutStatus === 'processing',
      )
        ? 2_000
        : false,
  });
  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <PracticeNotice lead="Practice provider: no real money moves.">
        This demo pays a made-up account. In production, our payout provider sends your pay and
        keeps your bank details, so we never see them.
      </PracticeNotice>
      <WhileYouWaitCard />
      {payments.data === undefined ? (
        payments.isError ? (
          <ErrorState
            title="Could not load your payments"
            message={describeProblem(payments.error).message}
            onRetry={() => payments.refetch()}
          />
        ) : (
          <Loading label="Loading your payments…">
            <CardSkeleton />
          </Loading>
        )
      ) : payments.data.length === 0 ? (
        <EmptyState
          title="No payments yet"
          description="When the team approves your work, we write the invoice for you and pay it automatically."
          titleAs="p"
        />
      ) : (
        <Card title="Invoices and payouts">
          <DataTable<Payment>
            label="Your self-billing invoices"
            rows={payments.data}
            getRowId={(row) => row.invoiceId}
            getRowLabel={(row) => row.number}
            getRowHref={(row) => `/payments/${row.invoiceId}`}
            columns={[
              {
                id: 'number',
                header: 'Invoice',
                cell: (row) => row.number,
              },
              { id: 'project', header: 'Project', cell: (row) => row.projectName },
              {
                id: 'amount',
                header: 'Amount',
                cell: (row) => formatAmount(row.totalMinor, row.currency),
              },
              {
                id: 'issued',
                header: 'Issued',
                cell: (row) => formatDate(row.issuedAt, { timeZone: 'UTC' }),
              },
              {
                id: 'status',
                header: 'Status',
                cell: (row) => (
                  <Badge tone={PAYOUT_TONES[row.payoutStatus]}>
                    {PAYOUT_LABELS[row.payoutStatus]}
                  </Badge>
                ),
              },
            ]}
          />
        </Card>
      )}
    </div>
  );
}
