import { describe, expect, it, vi } from 'vitest';
import {
  formatAmount,
  formatPay,
  payDefaultFromListing,
  type JobPay,
  type OfferPay,
} from './index.js';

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
    ['day', 'per day'],
    ['task', 'per task'],
    ['case', 'per case'],
    ['fixed', 'fixed fee'],
  ] as const)('preserves JPY and KWD precision for %s offers', (rateUnit, words) => {
    expect(formatPay({ currency: 'JPY', rateMinor: 5_000, rateUnit })).toBe(`JP¥5,000 ${words}`);
    expect(formatPay({ currency: 'KWD', rateMinor: 12_500, rateUnit })).toBe(
      `KWD\u00a012.500 ${words}`,
    );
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

  it.each([
    ['hour', 'per hour'],
    ['task', 'per task'],
    ['case', 'per case'],
  ] as const)(
    'keeps both range endpoints at the same precision for %s listings',
    (rateUnit, words) => {
      const gbp = { currency: 'GBP', minMinor: 4_500, maxMinor: 6_000, rateUnit };
      expect(formatPay({ ...gbp, maxMinor: 4_500 })).toBe(`£45 ${words}`);
      expect(formatPay(gbp)).toBe(`£45–£60 ${words}`);
      expect(formatPay({ ...gbp, maxMinor: 6_050 })).toBe(`£45.00–£60.50 ${words}`);
      expect(formatPay({ currency: 'JPY', minMinor: 5_000, maxMinor: 7_500, rateUnit })).toBe(
        `JP¥5,000–JP¥7,500 ${words}`,
      );
      expect(formatPay({ currency: 'KWD', minMinor: 12_500, maxMinor: 20_000, rateUnit })).toBe(
        `KWD\u00a012.500–KWD\u00a020.000 ${words}`,
      );
    },
  );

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
    [123_456, 'XCG', 'XCG\u00a01,234.56'],
    [1_234, 'XOF', 'XOF\u00a01,234'],
    [12_345, 'CLF', 'CLF\u00a01.2345'],
    [2_147_483_647, 'GBP', '£21,474,836.47'],
    [2_147_483_647, 'KWD', 'KWD\u00a02,147,483.647'],
    [Number.MAX_SAFE_INTEGER, 'GBP', '£90,071,992,547,409.91'],
  ])('formats %i minor units of %s as %s', (rateMinor, currency, expected) => {
    expect(formatPay({ ...offer, rateMinor, currency })).toBe(`${expected} per hour`);
  });

  it('uses the fixed prefixes for both supported locales', () => {
    expect(formatPay(listing, 'en-GB')).toBe('US$1,500–US$2,000 per case');
    expect(formatPay(listing, undefined)).toBe('US$1,500–US$2,000 per case');
    expect(formatPay(listing, 'en-US')).toBe('$1,500–$2,000 per case');
    expect(formatPay({ ...offer, currency: 'JPY' }, 'en-US')).toBe('¥4,500 per hour');
    expect(formatPay({ ...offer, currency: 'KWD' }, 'en-US')).toBe('KWD\u00a04.500 per hour');
  });

  it('formats exact symbols, digits and spaces without runtime locale data', () => {
    const numberFormat = new Proxy(Intl.NumberFormat, {
      construct() {
        throw new Error('Runtime number formatting used');
      },
    });
    vi.stubGlobal('Intl', { NumberFormat: numberFormat });
    try {
      expect(formatPay({ ...offer, currency: 'XCG', rateMinor: 123_456 })).toBe(
        'XCG\u00a01,234.56 per hour',
      );
      expect(formatPay({ ...offer, rateMinor: 2_147_483_647 }, 'en-US')).toBe(
        '£21,474,836.47 per hour',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(
    ['', 'en_GB', 'zz-ZZ', 'de-DE', 'fa', 'en', 'en-gb', 'en-GB-u-nu-arab', null, []].map(
      (locale) => ({ locale }),
    ),
  )('rejects invalid or unsupported locale $locale', ({ locale }) => {
    const error = new RangeError('Unsupported pay locale. Use en-GB or en-US.');
    expect(() => formatPay(offer, locale as unknown as string)).toThrow(error);
    expect(() => formatPay(null, locale as unknown as string)).toThrow(error);
  });

  it.each(['ZZZ', 'XXX', 'XAU', 'XDR'])(
    'rejects currencies without a verified scale (%s)',
    (currency) => {
      const error = new RangeError(
        'Unsupported pay currency: no verified ISO 4217 minor-unit scale',
      );
      expect(() => formatPay({ ...offer, currency })).toThrow(error);
      expect(() => payDefaultFromListing({ ...listing, currency })).toThrow(error);
    },
  );

  it.each(['', 'pounds', 'USD\n', 123, null])('rejects malformed currency %j', (currency) => {
    const error = new RangeError('Invalid pay currency');
    expect(() => formatPay({ ...offer, currency: currency as string })).toThrow(error);
    expect(() => payDefaultFromListing({ ...listing, currency: currency as string })).toThrow(
      error,
    );
  });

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

describe.each([
  ['formatPay', formatPay],
  ['payDefaultFromListing', payDefaultFromListing],
] as const)('%s pay shape validation', (_name, readPay) => {
  it.each([0, null, undefined])('rejects a listing with an extra rateMinor of %s', (rateMinor) => {
    const pay = { ...listing, rateMinor };
    expect(() => readPay(pay)).toThrow(new RangeError('Pay cannot mix offer and listing amounts'));
  });

  it.each(['minMinor', 'maxMinor'])('rejects an offer with only an extra %s field', (bound) => {
    for (const amount of [0, null, undefined]) {
      const pay = { ...offer, [bound]: amount } as unknown as JobPay;
      expect(() => readPay(pay)).toThrow(
        new RangeError('Pay cannot mix offer and listing amounts'),
      );
    }
  });

  it('rejects pay with no amount fields', () => {
    const pay = { currency: 'GBP', rateUnit: 'hour' } as JobPay;
    expect(() => readPay(pay)).toThrow(new RangeError('Pay requires offer or listing amounts'));
  });
});

describe('payDefaultFromListing', () => {
  it('rejects offer-only pay', () => {
    expect(() => payDefaultFromListing(offer as unknown as JobPay)).toThrow(
      new RangeError('Expected listing pay'),
    );
  });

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

describe('formatAmount', () => {
  it('formats one amount in minor units, with pence only when there are any', () => {
    expect(formatAmount(125_050, 'GBP')).toBe('£1,250.50');
    expect(formatAmount(120_000, 'usd')).toBe('US$1,200');
    expect(formatAmount(5_000, 'JPY')).toBe('JP¥5,000');
  });

  it('refuses a negative, fractional or unsafe amount', () => {
    for (const amount of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => formatAmount(amount, 'GBP')).toThrow(RangeError);
    }
  });
});
