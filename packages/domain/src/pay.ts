import type { JobRateUnit, RateUnit } from '@aptura/db/enums';

export type JobPay = { currency: string; rateUnit: JobRateUnit } & (
  { minMinor: number; maxMinor: number | null } | { minMinor: null; maxMinor: number }
);

export type OfferPay = { rateMinor: number; currency: string; rateUnit: RateUnit };

export type PayDefault = Omit<OfferPay, 'rateMinor' | 'rateUnit'> & {
  rateMinor: number | null;
  rateUnit: JobRateUnit;
};

const DEFAULT_LOCALE = 'en-GB';

const PAY_UNITS: {
  readonly [Unit in RateUnit]: { label: string; listing: Unit extends JobRateUnit ? true : false };
} = {
  hour: { label: 'per hour', listing: true },
  day: { label: 'per day', listing: false },
  task: { label: 'per task', listing: true },
  case: { label: 'per case', listing: true },
  fixed: { label: 'fixed fee', listing: false },
};

// ISO 4217 codes with a numeric minor-unit scale. Intl uses CLDR, whose scales and
// currency list vary by runtime. Keep recently retired codes for saved offer terms.
const CURRENCIES_BY_DIGITS = [
  'BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF',
  '',
  `AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BOV BRL BSD BTN BWP BYN BZD
   CAD CDF CHE CHF CHW CNY COP COU CRC CUC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP
   GEL GHS GIP GMD GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK
   LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK
   NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD
   SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU UZS VED VES WST XAD XCD
   XCG YER ZAR ZMW ZWG ZWL`,
  'BHD IQD JOD KWD LYD OMR TND',
  'CLF UYW',
];

const MINOR_DIGITS = new Map(
  CURRENCIES_BY_DIGITS.flatMap((codes, digits) =>
    codes
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((code) => [code, digits] as const),
  ),
);

function currencyDigits(currency: string): number {
  const digits =
    typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency)
      ? MINOR_DIGITS.get(currency.toUpperCase())
      : undefined;
  if (digits === undefined) throw new RangeError('Invalid pay currency');
  return digits;
}

function validateLocale(locale: string): void {
  try {
    // Unsupported locales can fall back to the host's default locale.
    if (typeof locale === 'string' && Intl.NumberFormat.supportedLocalesOf(locale).length > 0) {
      return;
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  throw new RangeError('Invalid pay locale');
}

function validatePayObject(pay: unknown): void {
  if (pay === null || typeof pay !== 'object' || Array.isArray(pay)) {
    throw new RangeError('Invalid pay details');
  }
}

function validateAmount(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError('Pay amounts must be non-negative safe integers in minor units');
  }
}

function validateListing({ rateUnit, minMinor, maxMinor }: JobPay): void {
  if (
    typeof rateUnit !== 'string' ||
    !Object.hasOwn(PAY_UNITS, rateUnit) ||
    !PAY_UNITS[rateUnit].listing
  ) {
    throw new RangeError('Unknown listing pay unit');
  }
  if (minMinor === null && maxMinor === null) {
    throw new RangeError('Listing pay requires a minimum or maximum amount');
  }
  if (minMinor !== null) validateAmount(minMinor);
  if (maxMinor !== null) validateAmount(maxMinor);
  if (minMinor !== null && maxMinor !== null && minMinor > maxMinor) {
    throw new RangeError('Minimum pay must not exceed maximum pay');
  }
}

function formatAmounts(amounts: readonly number[], currency: string, locale: string): string {
  const digits = currencyDigits(currency);
  const scale = 10n ** BigInt(digits);
  const minorAmounts = amounts.map((amount) => BigInt(amount));
  const shown = minorAmounts.some((amount) => amount % scale !== 0n) ? digits : 0;
  const money = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: shown,
    maximumFractionDigits: shown,
  });
  if (shown === 0) {
    return minorAmounts.map((amount) => money.format(amount / scale)).join('–');
  }

  // Format the integer and fractional digits separately so even engines that round
  // decimal strings through Number preserve the exact minor units.
  const fraction = new Intl.NumberFormat(locale, {
    useGrouping: false,
    minimumIntegerDigits: shown,
  });
  return minorAmounts
    .map((amount) =>
      money
        .formatToParts(amount / scale)
        .map((part) => (part.type === 'fraction' ? fraction.format(amount % scale) : part.value))
        .join(''),
    )
    .join('–');
}

/** Formats saved offer terms or advertised listing pay in integer ISO minor units. */
export function formatPay(pay: JobPay | OfferPay | null, locale = DEFAULT_LOCALE): string {
  validateLocale(locale);
  if (pay === null) return 'Pay will be confirmed in your offer';
  validatePayObject(pay);
  const { currency, rateUnit } = pay;

  if ('rateMinor' in pay) {
    if (typeof rateUnit !== 'string' || !Object.hasOwn(PAY_UNITS, rateUnit)) {
      throw new RangeError('Unknown pay unit');
    }
    validateAmount(pay.rateMinor);
    return `${formatAmounts([pay.rateMinor], currency, locale)} ${PAY_UNITS[rateUnit].label}`;
  }

  validateListing(pay);
  const { minMinor, maxMinor } = pay;
  const label = PAY_UNITS[rateUnit].label;
  if (minMinor === null) return `Up to ${formatAmounts([maxMinor], currency, locale)} ${label}`;
  if (maxMinor === null) return `From ${formatAmounts([minMinor], currency, locale)} ${label}`;
  const amounts = minMinor === maxMinor ? [minMinor] : [minMinor, maxMinor];
  return `${formatAmounts(amounts, currency, locale)} ${label}`;
}

/** Seed from the advertised minimum. A maximum alone leaves the offer amount open. */
export function payDefaultFromListing(pay: JobPay | null): PayDefault | null {
  if (pay === null) return null;
  validatePayObject(pay);
  validateListing(pay);
  currencyDigits(pay.currency);
  return { currency: pay.currency, rateUnit: pay.rateUnit, rateMinor: pay.minMinor };
}
