import type { JobRateUnit, RateUnit } from '@aptura/db/enums';

export type JobPay = { currency: string; rateUnit: JobRateUnit } & (
  { minMinor: number; maxMinor: number | null } | { minMinor: null; maxMinor: number }
);

export type OfferPay = { rateMinor: number; currency: string; rateUnit: RateUnit };

export type PayDefault = Omit<OfferPay, 'rateMinor' | 'rateUnit'> & {
  rateMinor: number | null;
  rateUnit: JobRateUnit;
};

const CURRENCY_PREFIXES: Record<'en-GB' | 'en-US', ReadonlyMap<string, string>> = {
  'en-GB': new Map([
    ['AUD', 'A$'],
    ['CAD', 'CA$'],
    ['EUR', '€'],
    ['GBP', '£'],
    ['INR', '₹'],
    ['JPY', 'JP¥'],
    ['NZD', 'NZ$'],
    ['USD', 'US$'],
  ]),
  'en-US': new Map([
    ['AUD', 'A$'],
    ['CAD', 'CA$'],
    ['EUR', '€'],
    ['GBP', '£'],
    ['INR', '₹'],
    ['JPY', '¥'],
    ['NZD', 'NZ$'],
    ['USD', '$'],
  ]),
};

const PAY_UNITS: {
  readonly [Unit in RateUnit]: { label: string; listing: Unit extends JobRateUnit ? true : false };
} = {
  hour: { label: 'per hour', listing: true },
  day: { label: 'per day', listing: false },
  task: { label: 'per task', listing: true },
  case: { label: 'per case', listing: true },
  fixed: { label: 'fixed fee', listing: false },
};

// ISO 4217 minor units, including legacy scales for saved offer terms. Codes with
// no listed numeric scale are rejected. CLDR scales may differ (e.g. IQD and LAK).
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

function payCurrency(currency: string): { code: string; digits: number } {
  if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) {
    throw new RangeError('Invalid pay currency');
  }
  const code = currency.toUpperCase();
  const digits = MINOR_DIGITS.get(code);
  if (digits === undefined) {
    throw new RangeError('Unsupported pay currency: no verified ISO 4217 minor-unit scale');
  }
  return { code, digits };
}

function isOfferPay(pay: JobPay | OfferPay): pay is OfferPay {
  if (pay === null || typeof pay !== 'object' || Array.isArray(pay)) {
    throw new RangeError('Invalid pay details');
  }
  const hasOffer = 'rateMinor' in pay;
  const hasListing = 'minMinor' in pay || 'maxMinor' in pay;
  if (hasOffer && hasListing) throw new RangeError('Pay cannot mix offer and listing amounts');
  if (!hasOffer && !hasListing) throw new RangeError('Pay requires offer or listing amounts');
  return hasOffer;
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

function formatAmounts(
  amounts: readonly number[],
  currency: string,
  locale: keyof typeof CURRENCY_PREFIXES,
): string {
  const { code, digits } = payCurrency(currency);
  const prefix = CURRENCY_PREFIXES[locale].get(code) ?? `${code}\u00a0`;
  const scale = 10n ** BigInt(digits);
  const minorAmounts = amounts.map((amount) => BigInt(amount));
  const showFraction = minorAmounts.some((amount) => amount % scale !== 0n);

  return minorAmounts
    .map((amount) => {
      const whole = String(amount / scale).replace(/\B(?=(\d{3})+$)/g, ',');
      const fraction = showFraction ? `.${String(amount % scale).padStart(digits, '0')}` : '';
      return `${prefix}${whole}${fraction}`;
    })
    .join('–');
}

/** Formats integer ISO minor units using en-GB (default) or en-US. */
export function formatPay(pay: JobPay | OfferPay | null, locale = 'en-GB'): string {
  if (locale !== 'en-GB' && locale !== 'en-US') {
    throw new RangeError('Unsupported pay locale. Use en-GB or en-US.');
  }
  if (pay === null) return 'Pay will be confirmed in your offer';
  const isOffer = isOfferPay(pay);
  const { currency, rateUnit } = pay;

  if (isOffer) {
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

/** One amount in integer ISO minor units, such as a payout: `formatAmount(12000, 'GBP')` is `£120`. */
export function formatAmount(amountMinor: number, currency: string, locale = 'en-GB'): string {
  if (locale !== 'en-GB' && locale !== 'en-US') {
    throw new RangeError('Unsupported pay locale. Use en-GB or en-US.');
  }
  validateAmount(amountMinor);
  return formatAmounts([amountMinor], currency, locale);
}

/** Seed from the advertised minimum. A maximum alone leaves the offer amount open. */
export function payDefaultFromListing(pay: JobPay | null): PayDefault | null {
  if (pay === null) return null;
  if (isOfferPay(pay)) throw new RangeError('Expected listing pay');
  validateListing(pay);
  payCurrency(pay.currency);
  return { currency: pay.currency, rateUnit: pay.rateUnit, rateMinor: pay.minMinor };
}
