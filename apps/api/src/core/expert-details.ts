import { formatPay } from '@aptura/domain';
import { z } from 'zod';

/** ISO 3166-1 alpha-2 country codes that are officially assigned. */
const COUNTRY_CODES: ReadonlySet<string> = new Set(
  `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS
   BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE
   EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM
   HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC
   LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA
   NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
   SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO
   TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`
    .trim()
    .split(/\s+/),
);

export const isCountryCode = (value: string): boolean => COUNTRY_CODES.has(value);

/** The IANA name the runtime knows this zone by, or undefined if it is not a real zone. */
export function canonicalTimeZone(value: string): string | undefined {
  // Plain offsets such as "+01:00" are not IANA zones, so require a region name or UTC.
  if (!/^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/.test(value)) return undefined;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Whether `formatPay` knows this ISO 4217 currency's minor-unit scale. */
export function isSupportedCurrency(currency: string): boolean {
  if (!/^[A-Z]{3}$/.test(currency)) return false;
  try {
    formatPay({ rateMinor: 0, currency, rateUnit: 'hour' });
    return true;
  } catch {
    return false;
  }
}

export const MAX_RATE_MINOR = 2_147_483_647;

const trimmed = (min: number, max: number, message: string) =>
  z.string().trim().min(min, message).max(max, message);

export const legalNameSchema = trimmed(1, 160, 'Enter your legal name (up to 160 characters).');

export const phoneSchema = trimmed(5, 40, 'Enter a phone number of 5 to 40 characters.').refine(
  (value) => (value.match(/[0-9]/g) ?? []).length >= 5,
  'A phone number needs at least 5 digits.',
);

export const countryCodeSchema = z
  .string()
  .trim()
  .refine(isCountryCode, 'Enter a two-letter country code, such as GB.');

export const timezoneSchema = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const zone = canonicalTimeZone(value);
    if (zone === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Choose a time zone from the list.' });
      return z.NEVER;
    }
    return zone;
  });

export function isLinkedinUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    (url.hostname === 'linkedin.com' || url.hostname.endsWith('.linkedin.com'))
  );
}

export const linkedinUrlSchema = z
  .string()
  .trim()
  .max(300, 'Use a LinkedIn link of up to 300 characters.')
  .refine(isLinkedinUrl, 'Enter an https://linkedin.com link, or leave this blank.');

export const weeklyHoursSchema = z
  .number()
  .int('Use a whole number of hours.')
  .min(0, 'Use 0 to 168 hours.')
  .max(168, 'Use 0 to 168 hours.');

export const hourlyRateSchema = z.strictObject({
  minor: z
    .number()
    .int('Use a whole number of minor units.')
    .min(0, 'The rate cannot be negative.')
    .max(MAX_RATE_MINOR, 'That rate is too large.'),
  currency: z.string().refine(isSupportedCurrency, 'Choose a supported currency.'),
});

/** The whole form. Optional fields are null when blank. */
export const detailsInputSchema = z.strictObject({
  legalName: legalNameSchema,
  phone: phoneSchema,
  countryCode: countryCodeSchema,
  timezone: timezoneSchema,
  linkedinUrl: z.union([z.null(), linkedinUrlSchema]),
  weeklyHoursAvailable: weeklyHoursSchema,
  hourlyRate: z.union([z.null(), hourlyRateSchema]),
});

export type DetailsInput = z.infer<typeof detailsInputSchema>;

/** What the form needs before an expert can apply. The rate and LinkedIn link are optional. */
export const requiredDetailsSchema = z.object({
  legalName: legalNameSchema,
  phone: phoneSchema,
  countryCode: countryCodeSchema,
  timezone: timezoneSchema,
  weeklyHoursAvailable: weeklyHoursSchema,
});
