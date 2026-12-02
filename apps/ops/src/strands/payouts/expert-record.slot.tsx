import { Badge, Card, formatAmount } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import type { PageProps } from '../../pages';
import { usePrivateApi } from '../../router';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READINESS = {
  not_started: 'No payout details',
  pending: 'Setup started',
  ready: 'Payout ready',
  needs_attention: 'Needs attention',
} as const;

/** On the ops expert record: payout readiness and payment history. */
export default function PayoutsOnRecord({ params }: PageProps) {
  const expertId = params.expertId ?? '';
  const scope = usePrivateApi();
  const summary = useQuery({
    ...scope.query(['payouts', 'expert', expertId], (rpc, signal) =>
      rpc.payouts.expertSummary.query({ expertId }, { signal }),
    ),
    enabled: UUID.test(expertId),
  });
  const data = summary.data;
  if (data === undefined) return null;
  return (
    <Card title="Payouts">
      <div className="flex flex-col gap-2">
        <p className="flex items-center gap-2">
          <Badge
            tone={
              data.status === 'ready'
                ? 'success'
                : data.status === 'needs_attention'
                  ? 'danger'
                  : 'neutral'
            }
          >
            {READINESS[data.status]}
          </Badge>
          {data.method !== null && (
            <span className="text-sm text-ink-muted">
              Bank account •• {data.method.last2} · {data.method.currency}
            </span>
          )}
        </p>
        {data.payments.length === 0 ? (
          <p className="text-sm text-ink-muted">No payments yet.</p>
        ) : (
          <ul className="text-sm">
            {data.payments.map((payment) => (
              <li key={payment.invoiceId}>
                {payment.number} · {formatAmount(payment.totalMinor, payment.currency)} ·{' '}
                {payment.payoutStatus}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
