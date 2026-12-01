import { describe, expect, it } from 'vitest';
import {
  formatDate,
  formatDateTime,
  formatFileSize,
  formatMoney,
  formatPay,
  formatRelativeTime,
  type Pay,
} from './format.js';

describe('formatMoney', () => {
  it.each([
    [150_000, 'GBP', '£1,500.00'],
    [1, 'GBP', '£0.01'],
    [0, 'GBP', '£0.00'],
    [-500, 'GBP', '-£5.00'],
    [-5, 'GBP', '-£0.05'],
    [4_550, 'USD', 'US$45.50'],
    [4_550, 'usd', 'US$45.50'],
    [1_500, 'JPY', 'JP¥1,500'],
  ])('formats %i %s as %s', (amount, currency, expected) => {
    expect(formatMoney(amount, currency)).toBe(expected);
  });

  it('uses three decimals for three-decimal currencies', () => {
    expect(formatMoney(1_234, 'KWD')).toMatch(/1\.234$/);
  });

  it('follows ISO 4217 where browser currency data differs (IQD has 3, LAK has 2)', () => {
    expect(formatMoney(1_234, 'IQD')).toMatch(/1\.234$/);
    expect(formatMoney(1_234, 'LAK')).toMatch(/12\.34$/);
  });

  it('keeps every digit of very large amounts', () => {
    expect(formatMoney(Number.MAX_SAFE_INTEGER, 'GBP')).toBe('£90,071,992,547,409.91');
  });

  it.each([10.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects %s because minor units must be a safe integer',
    (amount) => {
      expect(() => formatMoney(amount, 'GBP')).toThrow(RangeError);
    },
  );

  it('rejects something that is not a currency code', () => {
    expect(() => formatMoney(100, 'pounds')).toThrow(RangeError);
  });
});

describe('formatPay', () => {
  const units = [
    ['hour', 'per hour'],
    ['day', 'per day'],
    ['task', 'per task'],
    ['case', 'per case'],
    ['fixed', 'fixed fee'],
  ] as const;

  it.each(units)('formats a single amount and a range for %s', (unit, words) => {
    const single = { currency: 'GBP', minMinor: 4_500, unit };
    expect(formatPay(single)).toBe(`£45 ${words}`);
    expect(formatPay({ ...single, maxMinor: 6_000 })).toBe(`£45–£60 ${words}`);
    expect(formatPay({ ...single, maxMinor: 6_050 })).toBe(`£45.00–£60.50 ${words}`);
  });

  it.each(units)('formats currencies without two decimals for %s', (unit, words) => {
    const yen = { currency: 'JPY', minMinor: 5_000, unit };
    expect(formatPay(yen)).toBe(`JP¥5,000 ${words}`);
    expect(formatPay({ ...yen, maxMinor: 7_500 })).toBe(`JP¥5,000–JP¥7,500 ${words}`);

    // Intl puts a no-break space after "KWD".
    const NBSP = String.fromCharCode(160);
    const dinar = { currency: 'KWD', minMinor: 12_500, unit };
    expect(formatPay(dinar)).toBe(`KWD${NBSP}12.500 ${words}`);
    expect(formatPay({ ...dinar, maxMinor: 20_000 })).toBe(
      `KWD${NBSP}12.500–KWD${NBSP}20.000 ${words}`,
    );
  });

  it.each(['week', '', 'Hour', 'toString', '__proto__', undefined, null])(
    'rejects the unknown unit %j instead of guessing',
    (unit) => {
      // Stands in for a value from the API that the types do not know about yet.
      const pay = { currency: 'GBP', minMinor: 4_500, unit } as unknown as Pay;
      expect(() => formatPay(pay)).toThrow(RangeError);
      expect(() => formatPay(pay)).toThrow(`Unknown pay unit: "${String(unit)}"`);
    },
  );

  it('formats a range, dropping the decimals when both ends are whole', () => {
    expect(formatPay({ currency: 'USD', minMinor: 150_000, maxMinor: 200_000, unit: 'case' })).toBe(
      'US$1,500–US$2,000 per case',
    );
  });

  it('keeps decimals on both ends when either needs them', () => {
    expect(formatPay({ currency: 'GBP', minMinor: 4_500, maxMinor: 6_050, unit: 'hour' })).toBe(
      '£45.00–£60.50 per hour',
    );
  });

  it('shows one amount when the two ends match or there is no maximum', () => {
    const base = { currency: 'GBP', minMinor: 4_500, unit: 'hour' } as const;
    expect(formatPay({ ...base, maxMinor: 4_500 })).toBe('£45 per hour');
    expect(formatPay({ ...base, maxMinor: null })).toBe('£45 per hour');
  });

  it('puts the lower amount first', () => {
    expect(formatPay({ currency: 'GBP', minMinor: 6_000, maxMinor: 4_500, unit: 'task' })).toBe(
      '£45–£60 per task',
    );
  });

  it('handles currencies without decimals', () => {
    expect(formatPay({ currency: 'JPY', minMinor: 5_000, maxMinor: 7_500, unit: 'hour' })).toBe(
      'JP¥5,000–JP¥7,500 per hour',
    );
  });
});

describe('formatDate and formatDateTime', () => {
  it('uses the given time zone, not the one on this machine', () => {
    const instant = '2026-11-30T23:30:00Z';
    expect(formatDate(instant, { timeZone: 'Europe/London' })).toBe('30 Nov 2026');
    expect(formatDate(instant, { timeZone: 'Asia/Kolkata' })).toBe('1 Dec 2026');
  });

  it('keeps a date-only value on the same day in every time zone', () => {
    expect(formatDate('2026-12-01', { timeZone: 'America/Los_Angeles' })).toBe('1 Dec 2026');
    expect(formatDate('2026-12-01', { timeZone: 'Pacific/Auckland' })).toBe('1 Dec 2026');
  });

  it('shows the time zone next to the time, and follows daylight saving', () => {
    const options = { timeZone: 'Europe/London' };
    expect(formatDateTime('2026-12-01T14:05:00Z', options)).toBe('1 Dec 2026, 14:05 GMT');
    expect(formatDateTime('2026-07-01T14:05:00Z', options)).toBe('1 Jul 2026, 15:05 BST');
  });

  it('accepts Date objects, epoch milliseconds and offsets', () => {
    const date = new Date('2026-12-01T14:05:00Z');
    for (const value of [date, date.getTime(), '2026-12-01T16:05:00+02:00']) {
      expect(formatDateTime(value, { timeZone: 'UTC' })).toBe('1 Dec 2026, 14:05 UTC');
    }
  });

  it.each(['nonsense', '', '2026-12-01T14:05:00', '2026-02-31', new Date(Number.NaN)])(
    'rejects %s because it is not one exact moment or day',
    (value) => {
      expect(() => formatDate(value, { timeZone: 'UTC' })).toThrow(RangeError);
    },
  );

  it.each([
    '2026-02-31T12:00:00Z',
    '2026-02-29T12:00:00Z',
    '2100-02-29T12:00:00Z',
    '2026-04-31T23:30:00-05:00',
    '2026-13-01T12:00:00Z',
    '2026-12-00T12:00:00Z',
    '2026-12-01T25:00:00Z',
    '2026-12-01T12:60:00Z',
    '2026-12-01T12:00:00+99:99',
    '2026-12-01T12:00:00+05:',
  ])('rejects the impossible time %s instead of moving it to another date', (value) => {
    const options = { timeZone: 'UTC' };
    expect(() => formatDate(value, options)).toThrow(RangeError);
    expect(() => formatDateTime(value, options)).toThrow(RangeError);
    expect(() => formatRelativeTime(value, { ...options, now: 0 })).toThrow(RangeError);
    expect(() => formatRelativeTime(0, { ...options, now: value })).toThrow(RangeError);
  });

  it.each([
    ['2028-02-29T12:00:00Z', '29 Feb 2028, 12:00 UTC'],
    ['2000-02-29T12:00:00Z', '29 Feb 2000, 12:00 UTC'],
    ['2028-02-29T23:30:00-05:00', '1 Mar 2028, 04:30 UTC'],
    ['2028-03-01T00:30:00+05:30', '29 Feb 2028, 19:00 UTC'],
    ['2026-12-31T23:30:00-09:30', '1 Jan 2027, 09:00 UTC'],
    ['2026-12-01T12:00:00+14:00', '30 Nov 2026, 22:00 UTC'],
    ['2026-12-01T12:00:00+0545', '1 Dec 2026, 06:15 UTC'],
    ['2026-12-01T12:00:00+05', '1 Dec 2026, 07:00 UTC'],
    ['2026-12-01T12:00Z', '1 Dec 2026, 12:00 UTC'],
    ['2026-12-01T12:00:00.123456Z', '1 Dec 2026, 12:00 UTC'],
  ])('accepts %s', (value, expected) => {
    expect(formatDateTime(value, { timeZone: 'UTC' })).toBe(expected);
  });

  it('rejects a date without a time where a time is needed', () => {
    expect(() => formatDateTime('2026-12-01', { timeZone: 'UTC' })).toThrow(RangeError);
  });
});

describe('formatRelativeTime', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  const relative = (value: string, timeZone = 'UTC'): string =>
    formatRelativeTime(value, { now, timeZone });

  it.each([
    ['2026-12-01T12:00:00Z', 'just now'],
    ['2026-12-01T11:59:01Z', 'just now'],
    ['2026-12-01T12:00:59Z', 'just now'],
    ['2026-12-01T11:59:00Z', '1 minute ago'],
    ['2026-12-01T11:00:01Z', '59 minutes ago'],
    ['2026-12-01T11:00:00Z', '1 hour ago'],
    ['2026-11-30T12:00:01Z', '23 hours ago'],
    ['2026-11-30T12:00:00Z', 'yesterday'],
    ['2026-11-28T12:00:00Z', '3 days ago'],
    ['2026-11-01T12:00:00Z', '30 days ago'],
    ['2026-10-31T12:00:00Z', '31 Oct 2026'],
    ['2026-12-01T12:05:00Z', 'in 5 minutes'],
    ['2026-12-01T15:00:00Z', 'in 3 hours'],
    ['2026-12-02T12:00:00Z', 'tomorrow'],
    ['2026-12-04T12:00:00Z', 'in 3 days'],
    ['2027-03-01T12:00:00Z', '1 Mar 2027'],
  ])('formats %s as %s', (value, expected) => {
    expect(relative(value)).toBe(expected);
  });

  it('counts calendar days in the given time zone', () => {
    // 36.5 hours ago: 29 Nov in New York (two days back), already 30 Nov in London.
    const value = '2026-11-30T00:30:00Z';
    const later = new Date('2026-12-01T13:00:00Z');
    const at = (timeZone: string) => formatRelativeTime(value, { now: later, timeZone });
    expect(at('Europe/London')).toBe('yesterday');
    expect(at('America/New_York')).toBe('2 days ago');
  });

  it('never says "today" on a 25-hour day', () => {
    expect(
      formatRelativeTime('2026-10-24T23:05:00Z', {
        now: new Date('2026-10-25T23:35:00Z'),
        timeZone: 'Europe/London',
      }),
    ).toBe('24 hours ago');
  });
});

describe('formatFileSize', () => {
  it.each([
    [0, '0 B'],
    [999, '999 B'],
    [1_000, '1 kB'],
    [1_540_000, '1.5 MB'],
    [999_999, '1 MB'],
    [2_000_000_000, '2 GB'],
  ])('formats %i as %s', (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });
});
