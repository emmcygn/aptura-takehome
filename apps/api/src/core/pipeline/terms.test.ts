import { RATE_UNITS } from '@aptura/db/enums';
import { describe, expect, it } from 'vitest';
import type { AgreedTerms } from '../../contracts/staffing.js';
import { agreedTermsText, NO_VOLUME_PROMISE, payTermsText } from './terms.js';

const UNIT_WORDS = {
  hour: 'per hour',
  day: 'per day',
  task: 'per task',
  case: 'per case',
  fixed: 'fixed fee',
} as const;

const CURRENCIES = [
  { currency: 'EUR', rateMinor: 11_000, amount: '€110' },
  { currency: 'INR', rateMinor: 450_050, amount: '₹4,500.50' },
  { currency: 'JPY', rateMinor: 5_000, amount: 'JP¥5,000' },
  { currency: 'GBP', rateMinor: 0, amount: '£0' },
] as const;

const terms = {
  rateMinor: 11_000,
  currency: 'EUR',
  rateUnit: 'task',
  hoursPerWeek: 10,
  startsOn: '2027-01-04',
} satisfies AgreedTerms;

describe('payTermsText', () => {
  it.each(RATE_UNITS.flatMap((rateUnit) => CURRENCIES.map((money) => ({ ...money, rateUnit }))))(
    'writes $currency per $rateUnit with the currency code',
    (pay) => {
      const { amount, ...offer } = pay;
      expect(payTermsText(offer)).toBe(`${amount} ${UNIT_WORDS[pay.rateUnit]} (${pay.currency})`);
    },
  );

  it('refuses a currency it cannot format exactly', () => {
    expect(() => payTermsText({ rateMinor: 1, currency: 'ZZZ', rateUnit: 'hour' })).toThrow(
      RangeError,
    );
  });
});

describe('agreedTermsText', () => {
  it('writes every term on its own line', () => {
    expect(agreedTermsText(terms)).toBe(
      [
        'Pay: €110 per task (EUR)',
        'Estimated hours per week: 10',
        'Start date: 4 January 2027',
        NO_VOLUME_PROMISE,
      ].join('\n'),
    );
  });

  it.each(RATE_UNITS)('adds the promise sentence to %s pay only when it applies', (rateUnit) => {
    const text = agreedTermsText({ ...terms, rateUnit });
    expect(text.includes(NO_VOLUME_PROMISE)).toBe(rateUnit === 'task' || rateUnit === 'case');
  });

  it('says when the hours and start date are not specified', () => {
    expect(
      agreedTermsText({ ...terms, rateUnit: 'fixed', hoursPerWeek: null, startsOn: null }),
    ).toBe(
      [
        'Pay: €110 fixed fee (EUR)',
        'Estimated hours per week: Not specified',
        'Start date: Not specified',
      ].join('\n'),
    );
  });

  it('keeps the calendar date and uses no HTML', () => {
    const text = agreedTermsText({ ...terms, startsOn: '2028-02-29' });
    expect(text).toContain('Start date: 29 February 2028');
    expect(text).not.toMatch(/[<>&]/);
  });
});
