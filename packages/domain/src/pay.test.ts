import { describe, expect, it } from 'vitest';
import { formatPay, payDefaultFromListing, type JobPay, type OfferPay } from './index.js';

const offer = { currency: 'GBP', rateMinor: 4_500, rateUnit: 'hour' } satisfies OfferPay;
const listing = {
  currency: 'USD',
  minMinor: 150_000,
  maxMinor: 200_000,
  rateUnit: 'case',
} satisfies JobPay;

describe('formatPay', () => {
  it.each([
    ['hour', '£45 per hour'],
    ['day', '£45 per day'],
    ['task', '£45 per task'],
    ['case', '£45 per case'],
    ['fixed', '£45 fixed fee'],
  ] as const)('formats an offer per %s', (rateUnit, expected) => {
    expect(formatPay({ ...offer, rateUnit })).toBe(expected);
  });

  it.each([
    ['hour', 'per hour'],
    ['task', 'per task'],
    ['case', 'per case'],
  ] as const)('formats every listing shape per %s', (rateUnit, words) => {
    const pay = { ...listing, rateUnit };
    expect(formatPay(pay)).toBe(`US$1,500–US$2,000 ${words}`);
    expect(formatPay({ ...pay, maxMinor: 150_000 })).toBe(`US$1,500 ${words}`);
    expect(formatPay({ ...pay, maxMinor: null })).toBe(`From US$1,500 ${words}`);
    expect(formatPay({ ...pay, minMinor: null })).toBe(`Up to US$2,000 ${words}`);
  });

  it('shows the copy for an unrated listing', () => {
    expect(formatPay(null)).toBe('Pay will be confirmed in your offer');
  });

  it('keeps both range endpoints at the same precision', () => {
    expect(formatPay({ currency: 'GBP', minMinor: 4_500, maxMinor: 6_050, rateUnit: 'hour' })).toBe(
      '£45.00–£60.50 per hour',
    );
  });

  it('uses zero as a bound or a fee', () => {
    expect(formatPay({ ...offer, rateMinor: 0, rateUnit: 'fixed' })).toBe('£0 fixed fee');
    expect(formatPay({ ...listing, minMinor: 0 })).toBe('US$0–US$2,000 per case');
    expect(formatPay({ ...listing, minMinor: null, maxMinor: 0 })).toBe('Up to US$0 per case');
  });

  it.each([
    [4_550, 'usd', 'US$45.50'],
    [1_234, 'EUR', '€12.34'],
    [1_234, 'INR', '₹12.34'],
    [1_500, 'JPY', 'JP¥1,500'],
    [12_500, 'KWD', 'KWD\u00a012.500'],
    [20_000, 'KWD', 'KWD\u00a020'],
    [1_234, 'IQD', 'IQD\u00a01.234'],
    [1_234, 'LAK', 'LAK\u00a012.34'],
    [12_345, 'CLF', 'CLF\u00a01.2345'],
    [2_147_483_647, 'GBP', '£21,474,836.47'],
    [2_147_483_647, 'KWD', 'KWD\u00a02,147,483.647'],
    [Number.MAX_SAFE_INTEGER, 'GBP', '£90,071,992,547,409.91'],
  ])('formats %i minor units of %s as %s', (rateMinor, currency, expected) => {
    expect(formatPay({ ...offer, rateMinor, currency })).toBe(`${expected} per hour`);
  });

  it('honours an explicit locale for separators, placement, and numerals', () => {
    const pay = { ...offer, rateMinor: 123_456, currency: 'EUR' };
    expect(formatPay(pay, 'en-GB')).toBe('€1,234.56 per hour');
    expect(formatPay(pay, 'de-DE')).toBe('1.234,56\u00a0€ per hour');
    expect(formatPay(pay, 'en-GB-u-nu-arab')).toBe('١٬٢٣٤٫٥٦\u00a0€ per hour');
  });

  it.each(['', 'en_GB', 'zz-ZZ', null, []])('rejects invalid locale %j', (locale) => {
    expect(() => formatPay(offer, locale as unknown as string)).toThrow(
      new RangeError('Invalid pay locale'),
    );
    expect(() => formatPay(null, locale as unknown as string)).toThrow(
      new RangeError('Invalid pay locale'),
    );
  });

  it.each(['', 'pounds', 'ZZZ', 'XXX', 'XAU', 'USD\n', 123, null])(
    'rejects invalid currency %j',
    (currency) => {
      const error = new RangeError('Invalid pay currency');
      expect(() => formatPay({ ...offer, currency: currency as string })).toThrow(error);
      expect(() => payDefaultFromListing({ ...listing, currency: currency as string })).toThrow(
        error,
      );
    },
  );

  it.each([-1, 10.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '12', undefined])(
    'rejects invalid amounts %s on every bound and on offers',
    (amount) => {
      const error = new RangeError('Pay amounts must be non-negative safe integers in minor units');
      expect(() => formatPay({ ...offer, rateMinor: amount as number })).toThrow(error);
      for (const pay of [
        { ...listing, minMinor: amount as number },
        { ...listing, maxMinor: amount as number },
        { ...listing, minMinor: null, maxMinor: amount as number },
      ]) {
        expect(() => formatPay(pay)).toThrow(error);
        expect(() => payDefaultFromListing(pay)).toThrow(error);
      }
    },
  );

  it.each(['week', '', 'Hour', 'toString', '__proto__', undefined, null, ['hour']])(
    'rejects unknown pay unit %j',
    (rateUnit) => {
      expect(() => formatPay({ ...offer, rateUnit } as OfferPay)).toThrow(
        new RangeError('Unknown pay unit'),
      );
    },
  );

  it.each(['day', 'fixed', 'week'])('rejects invalid listing unit %s', (rateUnit) => {
    const pay = { ...listing, rateUnit } as JobPay;
    const error = new RangeError('Unknown listing pay unit');
    expect(() => formatPay(pay)).toThrow(error);
    expect(() => payDefaultFromListing(pay)).toThrow(error);
  });

  it('rejects reversed ranges', () => {
    const pay = { ...listing, maxMinor: 149_999 };
    const error = new RangeError('Minimum pay must not exceed maximum pay');
    expect(() => formatPay(pay)).toThrow(error);
    expect(() => payDefaultFromListing(pay)).toThrow(error);
  });

  it('requires at least one listing bound when pay is supplied', () => {
    const pay = { ...listing, minMinor: null, maxMinor: null } as unknown as JobPay;
    const error = new RangeError('Listing pay requires a minimum or maximum amount');
    expect(() => formatPay(pay)).toThrow(error);
    expect(() => payDefaultFromListing(pay)).toThrow(error);
  });

  it.each([undefined, 'private input', 123, []])('rejects malformed pay %j', (value) => {
    const error = new RangeError('Invalid pay details');
    expect(() => formatPay(value as unknown as JobPay)).toThrow(error);
    expect(() => payDefaultFromListing(value as unknown as JobPay)).toThrow(error);
  });
});

describe('payDefaultFromListing', () => {
  it.each([
    [12_500, 20_000, 12_500],
    [12_500, 12_500, 12_500],
    [12_500, null, 12_500],
    [null, 20_000, null],
    [0, 20_000, 0],
    [null, 0, null],
  ] satisfies [JobPay['minMinor'], JobPay['maxMinor'], number | null][])(
    'defaults a listing with minimum %s and maximum %s to %s',
    (minMinor, maxMinor, rateMinor) => {
      const pay = { ...listing, currency: 'KWD', minMinor, maxMinor } as JobPay;
      expect(payDefaultFromListing(pay)).toEqual({ currency: 'KWD', rateUnit: 'case', rateMinor });
    },
  );

  it.each(['hour', 'task', 'case'] as const)(
    'keeps the %s unit and currency unchanged',
    (rateUnit) => {
      expect(payDefaultFromListing({ ...listing, rateUnit, currency: 'usd' })).toEqual({
        currency: 'usd',
        rateUnit,
        rateMinor: 150_000,
      });
    },
  );

  it('returns null for an unrated listing', () => {
    expect(payDefaultFromListing(null)).toBeNull();
  });
});
