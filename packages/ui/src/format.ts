const DEFAULT_LOCALE = 'en-GB';

type LocaleOption = { locale?: string };

// --- Money -----------------------------------------------------------------

/**
 * ISO 4217 currencies that do not use two decimals. This is written out because browsers take
 * their defaults from a different source (CLDR), which disagrees for some currencies, such as IQD.
 */
const MINOR_DIGITS: Readonly<Record<string, number>> = {
  ...Object.fromEntries(
    'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF'
      .split(' ')
      .map((code) => [code, 0]),
  ),
  ...Object.fromEntries('BHD IQD JOD KWD LYD OMR TND'.split(' ').map((code) => [code, 3])),
  CLF: 4,
  UYW: 4,
};

const minorDigits = (currency: string): number => MINOR_DIGITS[currency.toUpperCase()] ?? 2;

const isWhole = (amountMinor: number, currency: string): boolean =>
  amountMinor % 10 ** minorDigits(currency) === 0;

function money(amountMinor: number, currency: string, locale: string, decimals: boolean): string {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError(`Money must be a whole number of minor units, got ${amountMinor}`);
  }
  const digits = minorDigits(currency);
  // Place the decimal point in text, because dividing would lose digits on very large amounts.
  const padded = String(Math.abs(amountMinor)).padStart(digits + 1, '0');
  const whole = padded.slice(0, padded.length - digits);
  const fraction = padded.slice(padded.length - digits);
  const decimal = `${amountMinor < 0 ? '-' : ''}${whole}${digits > 0 ? `.${fraction}` : ''}`;
  const shown = decimals ? digits : 0;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: shown,
    maximumFractionDigits: shown,
  }).format(decimal as `${number}`);
}

/** `formatMoney(150000, 'GBP')` gives `£1,500.00`. The amount is in integer minor units (pence). */
export function formatMoney(
  amountMinor: number,
  currency: string,
  { locale = DEFAULT_LOCALE }: LocaleOption = {},
): string {
  return money(amountMinor, currency, locale, true);
}

/** Job listings use `hour`, `task` or `case`. Offers can also use `day` or `fixed`. */
export type PayUnit = 'hour' | 'day' | 'task' | 'case' | 'fixed';

const PAY_UNIT_WORDS: Readonly<Record<PayUnit, string>> = {
  hour: 'per hour',
  day: 'per day',
  task: 'per task',
  case: 'per case',
  fixed: 'fixed fee',
};

export type Pay = {
  currency: string;
  minMinor: number;
  /** Leave out, or pass null, for a single rate. */
  maxMinor?: number | null;
  unit: PayUnit;
};

/**
 * `£45 per hour`, `US$1,500–US$2,000 per case` or `£5,000 fixed fee`. Decimals show only if an
 * amount needs them. Throws `RangeError` for an unknown unit, because guessing could misstate pay.
 */
export function formatPay(
  { currency, minMinor, maxMinor, unit }: Pay,
  { locale = DEFAULT_LOCALE }: LocaleOption = {},
): string {
  // API data can be newer than these types. `hasOwn` also rejects names like "toString".
  if (!Object.hasOwn(PAY_UNIT_WORDS, unit)) {
    throw new RangeError(`Unknown pay unit: "${String(unit)}"`);
  }
  const amounts = [...new Set([minMinor, maxMinor ?? minMinor])].sort((a, b) => a - b);
  const decimals = !amounts.every((amount) => isWhole(amount, currency));
  const text = amounts.map((amount) => money(amount, currency, locale, decimals)).join('–');
  return `${text} ${PAY_UNIT_WORDS[unit]}`;
}

// --- Dates -----------------------------------------------------------------

/**
 * A `Date`, epoch milliseconds, or an ISO timestamp with a four-digit year and `Z` or an offset
 * such as `+05`, `+0530` or `+05:30`. The time zone is required for timestamp strings.
 */
export type Instant = Date | number | string;

export type DateOptions = LocaleOption & {
  /** IANA name, such as `Europe/London`. Required, so output never depends on the machine. */
  timeZone: string;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
// The date, the time, then Z or an offset such as +05:30, +0530 or +05.
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:Z|([+-]\d{2})(?::?(\d{2}))?)$/i;

/** Reads a moment in time, and throws `RangeError` for anything unclear or impossible. */
export function toInstant(value: Instant): Date {
  let parsed = value;
  if (typeof value === 'string') {
    const timestamp = TIMESTAMP.exec(value);
    if (!timestamp) throw new RangeError('Expected an ISO timestamp with a time zone');
    const [, day = '', time, offsetHours, offsetMinutes = '00'] = timestamp;
    // Checked as written, before the offset is applied, because an offset can change the date.
    toCalendarDate(day);
    // Normalize offsets to +05:30 for consistent parsing across browsers.
    parsed = `${day}T${time}${offsetHours ? `${offsetHours}:${offsetMinutes}` : 'Z'}`;
  }
  const date = new Date(parsed);
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`Expected a moment in time with a time zone, got "${String(value)}"`);
  }
  return date;
}

function toCalendarDate(value: string): Date {
  const date = new Date(`${value}T00:00:00Z`);
  // Some engines roll 31 February over to March instead of rejecting it.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new RangeError(`Not a real date: "${value}"`);
  }
  return date;
}

/** `1 Dec 2026`. A plain `YYYY-MM-DD` value is a calendar day, so the time zone never moves it. */
export function formatDate(
  value: Instant,
  { timeZone, locale = DEFAULT_LOCALE }: DateOptions,
): string {
  const dateOnly = typeof value === 'string' && DATE_ONLY.test(value);
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: dateOnly ? 'UTC' : timeZone,
  }).format(dateOnly ? toCalendarDate(value) : toInstant(value));
}

/** `1 Dec 2026, 14:05 GMT`. Always names the time zone. */
export function formatDateTime(
  value: Instant,
  { timeZone, locale = DEFAULT_LOCALE }: DateOptions,
): string {
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    timeZone,
  }).format(toInstant(value));
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Whole days since 1970 for the calendar day that `date` falls on in `timeZone`. */
function dayNumber(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    timeZone,
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day')) / DAY;
}

/**
 * `5 minutes ago`, `yesterday`, `in 3 days`. Under 24 hours it counts hours; after that it counts
 * calendar days in `timeZone`; beyond 30 days it shows the date.
 */
export function formatRelativeTime(
  value: Instant,
  { now, timeZone, locale = DEFAULT_LOCALE }: DateOptions & { now: Instant },
): string {
  const date = toInstant(value);
  const current = toInstant(now);
  const diff = date.getTime() - current.getTime();
  const size = Math.abs(diff);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });

  if (size < MINUTE) return 'just now';
  if (size < HOUR) return relative.format(Math.trunc(diff / MINUTE), 'minute');
  const days = dayNumber(date, timeZone) - dayNumber(current, timeZone);
  // The second check covers the 25-hour day when clocks go back.
  if (size < DAY || days === 0) return relative.format(Math.trunc(diff / HOUR), 'hour');
  if (Math.abs(days) <= 30) return relative.format(days, 'day');
  return formatDate(date, { timeZone, locale });
}

// --- Files -----------------------------------------------------------------

const FILE_UNITS = ['B', 'kB', 'MB', 'GB'] as const;

/** `1.5 MB`. Uses decimal units, the same as macOS and most upload limits. */
export function formatFileSize(bytes: number): string {
  let size = bytes;
  let unit = 0;
  // 999.95 rounds up to 1000, so move up a unit before that happens.
  while (size >= (unit === 0 ? 1_000 : 999.95) && unit < FILE_UNITS.length - 1) {
    size /= 1_000;
    unit += 1;
  }
  return `${Number(size.toFixed(1))} ${FILE_UNITS[unit]}`;
}
