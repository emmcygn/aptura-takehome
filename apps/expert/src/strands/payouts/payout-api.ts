import type { ApiScope } from '../../trpc';

type Rpc = ApiScope['rpc'];
export type PayoutStatus = Awaited<ReturnType<Rpc['payouts']['myStatus']['query']>>;
export type Payment = Awaited<ReturnType<Rpc['payouts']['myPayments']['query']>>['items'][number];
export type Invoice = Awaited<ReturnType<Rpc['payouts']['myInvoice']['query']>>;

export const payoutStatusKey = ['payouts', 'my-status'] as const;
export const paymentsKey = ['payouts', 'my-payments'] as const;

export const PAYOUT_LABELS: Record<Payment['payoutStatus'], string> = {
  queued: 'Queued',
  processing: 'On its way',
  paid: 'Paid',
  returned: 'Returned by the bank',
  failed: 'Not sent',
};

export const PAYOUT_TONES = {
  queued: 'neutral',
  processing: 'info',
  paid: 'success',
  returned: 'danger',
  failed: 'warning',
} as const satisfies Record<Payment['payoutStatus'], string>;
