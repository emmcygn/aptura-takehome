import { describe, expect, it } from 'vitest';
import { formatAmount } from './pay.js';
import {
  canRetryPayout,
  invoiceNumber,
  payoutKeys,
  payoutMethodSummary,
  priceInvoice,
} from './payouts.js';

describe('invoiceNumber', () => {
  it('pads the yearly sequence to four digits and grows past it', () => {
    expect(invoiceNumber(2026, 1)).toBe('APT-SB-2026-0001');
    expect(invoiceNumber(2026, 42)).toBe('APT-SB-2026-0042');
    expect(invoiceNumber(2026, 12345)).toBe('APT-SB-2026-12345');
  });

  it('refuses a zero, negative or fractional sequence and odd years', () => {
    expect(() => invoiceNumber(2026, 0)).toThrow(RangeError);
    expect(() => invoiceNumber(2026, 1.5)).toThrow(RangeError);
    expect(() => invoiceNumber(26, 1)).toThrow(RangeError);
  });
});

describe('priceInvoice', () => {
  it('multiplies hours by the rate in whole minor units', () => {
    const priced = priceInvoice([
      { description: ' Review ', quantity: 7.5, unit: 'hour', unitAmountMinor: 9_000 },
      { description: 'Write-up', quantity: 1, unit: 'fixed', unitAmountMinor: 5_000 },
    ]);
    expect(priced.lines.map((line) => line.amountMinor)).toEqual([67_500, 5_000]);
    expect(priced.lines[0]?.description).toBe('Review');
    expect(priced.totalMinor).toBe(72_500);
  });

  it('rounds half up to a whole penny', () => {
    expect(
      priceInvoice([{ description: 'x', quantity: 0.33, unit: 'hour', unitAmountMinor: 150 }])
        .totalMinor,
    ).toBe(50); // 49.5 -> 50
  });

  it('refuses empty invoices, three-decimal quantities and zero totals', () => {
    expect(() => priceInvoice([])).toThrow(RangeError);
    expect(() =>
      priceInvoice([{ description: 'x', quantity: 1.005, unit: 'hour', unitAmountMinor: 1 }]),
    ).toThrow(RangeError);
    expect(() =>
      priceInvoice([{ description: 'x', quantity: 1, unit: 'hour', unitAmountMinor: 0 }]),
    ).toThrow(RangeError);
  });
});

describe('payouts', () => {
  it('uses one provider key per attempt, so a redelivery reuses the same payment', () => {
    expect(payoutKeys.payment('p1', 1)).toBe(payoutKeys.payment('p1', 1));
    expect(payoutKeys.payment('p1', 2)).not.toBe(payoutKeys.payment('p1', 1));
  });

  it('retries only a returned or failed payout', () => {
    expect(canRetryPayout('returned')).toBe(true);
    expect(canRetryPayout('failed')).toBe(true);
    expect(canRetryPayout('queued')).toBe(false);
    expect(canRetryPayout('processing')).toBe(false);
    expect(canRetryPayout('paid')).toBe(false);
  });

  it('shows at most the last two digits', () => {
    expect(payoutMethodSummary({ currency: 'GBP', last2: '42' })).toBe('Bank account •• 42 · GBP');
    expect(() => payoutMethodSummary({ currency: 'GBP', last2: '1234' })).toThrow();
  });

  it('formats amounts with the shared pay rules', () => {
    expect(formatAmount(72_500, 'GBP')).toBe('£725');
    expect(formatAmount(12_345, 'EUR')).toBe('€123.45');
    expect(() => formatAmount(-1, 'GBP')).toThrow(RangeError);
  });
});
