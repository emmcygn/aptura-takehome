/*
 * Rules for self-billing invoices and payouts. Pure functions: the payouts
 * module and both apps use them, and they are unit tested on their own.
 */

export interface InvoiceLineInput {
  /** Made-up text only, e.g. "Clinical evidence review: deliverable 1". */
  description: string;
  /** Hours or items, up to two decimal places. */
  quantity: number;
  unit: 'hour' | 'day' | 'task' | 'case' | 'fixed';
  /** Integer minor units per unit. */
  unitAmountMinor: number;
}

export interface InvoiceLine extends InvoiceLineInput {
  amountMinor: number;
}

export const MAX_INVOICE_LINES = 20;
/** Keeps every total inside a Postgres `integer`. */
export const MAX_INVOICE_TOTAL_MINOR = 2_000_000_000;

/** `APT-SB-2026-0001`: the yearly sequence, at least four digits. */
export function invoiceNumber(year: number, seq: number): string {
  if (!Number.isInteger(year) || year < 2000 || year > 9999) {
    throw new RangeError('Invoice year out of range');
  }
  if (!Number.isSafeInteger(seq) || seq < 1) throw new RangeError('Invoice sequence must be > 0');
  return `APT-SB-${year}-${String(seq).padStart(4, '0')}`;
}

/** Each line's amount, rounded half up to a whole minor unit, and the total. */
export function priceInvoice(inputs: readonly InvoiceLineInput[]): {
  lines: InvoiceLine[];
  totalMinor: number;
} {
  if (inputs.length < 1 || inputs.length > MAX_INVOICE_LINES) {
    throw new RangeError(`An invoice has 1 to ${MAX_INVOICE_LINES} lines`);
  }
  let total = 0n;
  const lines = inputs.map((input) => {
    const description = input.description.trim();
    if (description.length < 1 || description.length > 200) {
      throw new RangeError('Line descriptions are 1 to 200 characters');
    }
    const hundredths = Math.round(input.quantity * 100);
    if (!Number.isFinite(input.quantity) || hundredths < 1 || hundredths > 1_000_000) {
      throw new RangeError('Quantity must be between 0.01 and 10,000');
    }
    if (Math.abs(input.quantity * 100 - hundredths) > 1e-6) {
      throw new RangeError('Quantity has at most two decimal places');
    }
    if (!Number.isSafeInteger(input.unitAmountMinor) || input.unitAmountMinor < 0) {
      throw new RangeError('Unit amounts are non-negative integer minor units');
    }
    const amount = (BigInt(hundredths) * BigInt(input.unitAmountMinor) + 50n) / 100n;
    total += amount;
    return { ...input, description, amountMinor: Number(amount) };
  });
  if (total < 1n || total > BigInt(MAX_INVOICE_TOTAL_MINOR)) {
    throw new RangeError('Invoice total out of range');
  }
  return { lines, totalMinor: Number(total) };
}

/*
 * Idempotency keys sent to the provider. The same key always gets the same
 * provider object back, so a redelivered job can never pay twice. A retry
 * after a returned or failed payment uses the next attempt number.
 */
export const payoutKeys = {
  recipient: (expertId: string) => `aptura:recipient:${expertId}`,
  invoice: (invoiceId: string) => `aptura:invoice:${invoiceId}`,
  payment: (payoutId: string, attempt: number) => `aptura:payment:${payoutId}:${attempt}`,
};

export type PayoutState = 'queued' | 'processing' | 'paid' | 'returned' | 'failed';

/** Only a payout the bank sent back, or the provider failed, may be tried again. */
export function canRetryPayout(status: PayoutState): boolean {
  return status === 'returned' || status === 'failed';
}

/** What the expert sees about their account, e.g. `Bank account •• 42 · GBP`. */
export function payoutMethodSummary(method: { currency: string; last2: string }): string {
  if (!/^[0-9]{2}$/.test(method.last2)) throw new RangeError('Only the last two digits are kept');
  return `Bank account •• ${method.last2} · ${method.currency}`;
}

/** Plain-language status for experts and ops. */
export const PAYOUT_STATUS_LABELS: Record<PayoutState, string> = {
  queued: 'Queued',
  processing: 'On its way',
  paid: 'Paid',
  returned: 'Returned by the bank',
  failed: 'Failed',
};
