import { RATE_UNITS } from '@aptura/db/enums';
import { formatPay } from '@aptura/domain';
import { z } from 'zod';

/** True when the currency is one `formatPay` can show exactly. */
function isSupportedCurrency(currency: string): boolean {
  try {
    formatPay({ currency, rateMinor: 0, rateUnit: 'hour' });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/**
 * The terms ops sends. Nothing is filled in for them except the expiry. The
 * start date is compared with the database's date when the offer is sent.
 */
export const offerTermsSchema = z.strictObject({
  rateMinor: z.int32().nonnegative(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .refine(isSupportedCurrency, { message: 'Choose a supported currency' }),
  rateUnit: z.enum(RATE_UNITS),
  hoursPerWeek: z.int().min(1).max(168).nullable(),
  startsOn: z.iso.date().nullable(),
  /** Blank is saved as null. */
  message: z
    .string()
    .trim()
    .max(2000)
    .transform((value) => (value === '' ? null : value))
    .nullable(),
  expiresInDays: z.int().min(1).max(30).default(7),
});

export type OfferTermsInput = z.output<typeof offerTermsSchema>;

export const applicationInputSchema = z.strictObject({ applicationId: z.uuid() });

export const sendOfferSchema = z.strictObject({
  applicationId: z.uuid(),
  terms: offerTermsSchema,
});

export const withdrawOfferSchema = z.strictObject({ offerId: z.uuid() });

export const replaceOfferSchema = z.strictObject({
  applicationId: z.uuid(),
  expectedOfferId: z.uuid(),
  /** The active consent from that offer that ops was shown, or null if there was none. */
  expectedConsentId: z.uuid().nullable(),
  terms: offerTermsSchema,
});

const responseFields = {
  offerId: z.uuid(),
  /** The revision shown with the test list. Null when there is no project. */
  requirementsRevision: z.int32().positive().nullable(),
};

/** Accepting needs the hash of the text shown. Declining saves no text. */
export const respondToOfferSchema = z.discriminatedUnion('response', [
  z.strictObject({
    ...responseFields,
    response: z.literal('accept'),
    agreementHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({ ...responseFields, response: z.literal('decline') }),
]);
