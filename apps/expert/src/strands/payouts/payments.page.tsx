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
} from '@aptura/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { describeProblem } from '../../problems';
import { ProviderNotice } from '../../provider-modes';
import { usePrivateApi } from '../../router';
import { paymentsKey, PAYOUT_LABELS, PAYOUT_TONES, type Payment } from './payout-api';
import { WhileYouWaitCard } from './while-you-wait';

/** Practice invoices and the payouts for them. Refreshes while one is on its way. */
export default function PaymentsPage() {
  const scope = usePrivateApi();
  // 20 at a time, newest first. While a payout is on its way, the loaded pages refresh.
  const payments = useInfiniteQuery({
    queryKey: paymentsKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      scope.rpc.payouts.myPayments.query(
        pageParam === undefined ? undefined : { cursor: pageParam },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) =>
        page.items.some(
          ({ payoutStatus }) => payoutStatus === 'queued' || payoutStatus === 'processing',
        ),
      )
        ? 2_000
        : false,
  });
  const rows = payments.data?.pages.flatMap((page) => page.items);
  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <ProviderNotice kind="payouts" lead="Practice provider: no real money moves.">
        This demo pays a made-up account. In production, our payout provider sends your pay and
        keeps your bank details, so we never see them.
      </ProviderNotice>
      <WhileYouWaitCard />
      {rows === undefined ? (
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
      ) : rows.length === 0 ? (
        <EmptyState
          title="No payments yet"
          description="When the team approves your work, we write the invoice for you and pay it after the required checks."
          titleAs="p"
        />
      ) : (
        <Card title="Invoices and payouts">
          <DataTable<Payment>
            label="Your invoices"
            rows={rows}
            loadMore={{
              hasMore: payments.hasNextPage,
              loading: payments.isFetchingNextPage,
              onLoadMore: () => void payments.fetchNextPage(),
              summary: `Showing ${rows.length}`,
              label: 'Show older payments',
            }}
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
