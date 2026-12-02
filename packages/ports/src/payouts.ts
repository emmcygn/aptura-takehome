/*
 * A payout provider, shaped like Trolley's API (https://developers.trolley.com/api/):
 *
 *   recipient       POST /v1/recipients                    -> createRecipient
 *   payout method   the hosted Recipient Widget            -> recipientOnboardingUrl, getRecipient
 *   invoice         POST /v1/invoices/create (with lines)  -> createInvoice
 *   payment         POST /v1/invoices/payment/create       -> payInvoice, getPayment
 *
 * We never see bank details: the provider's hosted page collects them and we
 * read back only what `getRecipient` returns (country, currency, last two
 * digits). Every create takes an idempotency key, and the same key always
 * returns the same provider object, so a retried job can't pay twice.
 * See docs/payouts.md for how a real Trolley or Stripe Connect adapter plugs in.
 */

export type PayoutProviderName = 'fake' | 'trolley' | 'stripe_connect';

/** What we may keep about a payout method. Never an account number. */
export interface PayoutMethodSummary {
  /** ISO 3166-1 alpha-2, e.g. `GB`. */
  country: string;
  /** ISO 4217, e.g. `GBP`. */
  currency: string;
  /** The last two digits of the account. */
  last2: string;
}

export interface PayoutRecipient {
  recipientRef: string;
  /** `incomplete` until the expert finishes the hosted page. */
  status: 'incomplete' | 'active';
  payoutMethod: PayoutMethodSummary | null;
}

export interface PayoutInvoiceLine {
  description: string;
  amountMinor: number;
}

/** `processing` until the bank settles. `returned` means the bank sent it back. */
export type PayoutPaymentStatus = 'processing' | 'paid' | 'returned' | 'failed';

/** Fixed reason codes. A real adapter maps the provider's own codes onto these. */
export const PAYOUT_FAILURE_CODES = [
  'account_returned',
  'recipient_incomplete',
  'provider_rejected',
] as const;
export type PayoutFailureCode = (typeof PAYOUT_FAILURE_CODES)[number];

export interface PayoutPayment {
  paymentRef: string;
  status: PayoutPaymentStatus;
  failureCode?: PayoutFailureCode;
}

export interface PayoutPort {
  readonly provider: PayoutProviderName;
  /** Creates (or returns) the provider's recipient for one expert. */
  createRecipient(a: {
    expertId: string;
    /** Our stable ID for the recipient (Trolley `referenceId`). */
    referenceId: string;
    idempotencyKey: string;
  }): Promise<{ recipientRef: string }>;
  /** Where the expert enters bank details on the provider's own page. */
  recipientOnboardingUrl(a: { recipientRef: string; returnUrl: string }): Promise<string>;
  getRecipient(recipientRef: string): Promise<PayoutRecipient | undefined>;
  createInvoice(a: {
    recipientRef: string;
    /** Our self-billing invoice number, e.g. `APT-SB-2026-0001`. */
    invoiceNumber: string;
    currency: string;
    lines: readonly PayoutInvoiceLine[];
    idempotencyKey: string;
  }): Promise<{ invoiceRef: string }>;
  /** Pays an invoice in full. The same key returns the same payment. */
  payInvoice(a: {
    invoiceRef: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  }): Promise<PayoutPayment>;
  getPayment(paymentRef: string): Promise<PayoutPayment | undefined>;
}

/** The provider refused a request in a way a retry won't fix. */
export class PayoutRequestError extends Error {
  constructor(readonly reason: PayoutFailureCode | 'idempotency_key_reused' | 'not_found') {
    super(reason);
    this.name = 'PayoutRequestError';
  }
}
