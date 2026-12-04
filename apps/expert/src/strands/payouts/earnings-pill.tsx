import { ButtonLink, formatAmount } from '@aptura/ui';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { usePrivateAccountId, usePrivateApi } from '../../router';

export function EarningsPill() {
  const scope = usePrivateApi();
  const accountId = usePrivateAccountId();
  const { pathname } = useLocation();
  const earnings = useQuery({
    ...scope.query(['expert-home', accountId, 'earnings'], (rpc, signal) =>
      rpc.experts.myEarnings.query(undefined, { signal }),
    ),
    // Home's setup bar owns this read; the pill observes its cache entry there. Practice
    // provider pages stay isolated because their save/restore protocol permits no extra reads.
    enabled: pathname !== '/home' && pathname !== '/welcome' && !pathname.startsWith('/fake/'),
  });
  const data = earnings.data as
    { primaryCurrency?: unknown; earned?: unknown; potential?: unknown } | null | undefined;
  if (
    typeof data?.primaryCurrency !== 'string' ||
    !Array.isArray(data.earned) ||
    !Array.isArray(data.potential)
  )
    return null;
  const currency = data.primaryCurrency;
  const earned = data.earned.find((row) => row.currency === currency)?.minor ?? 0;
  const potential = data.potential.find((row) => row.currency === currency)?.minor ?? 0;
  return (
    <ButtonLink variant="secondary" href="/earnings" className="max-w-[12rem] sm:max-w-none">
      <span className="sm:hidden">
        {formatAmount(earned, currency)} · up to {formatAmount(potential, currency)}
      </span>
      <span className="max-sm:hidden">
        {formatAmount(earned, currency)} earned · up to {formatAmount(potential, currency)}
      </span>
      <span aria-hidden="true">›</span>
    </ButtonLink>
  );
}
