import type { JobRateUnit } from '@aptura/db/enums';
import { JOB_RATE_UNITS } from '@aptura/db/enums';
import { formatPay, type JobPay } from '@aptura/domain';
import { z } from 'zod';

/** The `integer` column limit. */
const MAX_MINOR = 2_147_483_647;

/** A listing's pay as the four `jobs` columns. All four are null, or they hold one whole value. */
export interface PayColumns {
  rateMinMinor: number | null;
  rateMaxMinor: number | null;
  rateCurrency: string | null;
  rateUnit: JobRateUnit | null;
}

const amount = z.number().int().min(0).max(MAX_MINOR);

export const MAXIMUM_REQUIRED = 'Enter the rate or the most you will pay.';

/** The currency has to be one the shared formatter can show, so it never needs a second list here. */
const payValue = (allowMinimumOnly: boolean) =>
  z
    .strictObject({
      currency: z.string().regex(/^[A-Z]{3}$/, 'Use a three-letter currency code, such as GBP.'),
      rateUnit: z.enum(JOB_RATE_UNITS),
      minMinor: amount.nullable(),
      maxMinor: amount.nullable(),
    })
    .superRefine((pay, context) => {
      if (pay.maxMinor === null && (pay.minMinor === null || !allowMinimumOnly)) {
        context.addIssue({ code: 'custom', path: ['maxMinor'], message: MAXIMUM_REQUIRED });
        return;
      }
      if (pay.minMinor !== null && pay.maxMinor !== null && pay.minMinor > pay.maxMinor) {
        context.addIssue({
          code: 'custom',
          path: ['minMinor'],
          message: 'The lowest rate cannot be more than the highest.',
        });
      }
      try {
        formatPay(pay as JobPay);
      } catch {
        context.addIssue({
          code: 'custom',
          path: ['currency'],
          message: 'This currency is not supported.',
        });
      }
    })
    .transform(({ currency, rateUnit, minMinor, maxMinor }): JobPay => {
      if (minMinor !== null) return { currency, rateUnit, minMinor, maxMinor };
      // `superRefine` has already refused a value with no amounts.
      if (maxMinor === null) throw new RangeError('An amount is required');
      return { currency, rateUnit, minMinor: null, maxMinor };
    });

/**
 * One whole new pay value: a single rate (minimum equals maximum), a range, or only
 * a maximum. A minimum with no maximum is not offered.
 */
export const jobPaySchema = payValue(false);

/**
 * Pay sent with an edit. It can also be a minimum with no maximum, so an older job can
 * keep that pay. The edit must check with `isMinimumOnly` that it is not a new value.
 */
export const editedJobPaySchema = payValue(true);

export const isMinimumOnly = (pay: JobPay | null): boolean => pay?.maxMinor === null;

/** The columns for a pay value, or for no pay. */
export function payColumns(pay: JobPay | null): PayColumns {
  return pay === null
    ? { rateMinMinor: null, rateMaxMinor: null, rateCurrency: null, rateUnit: null }
    : {
        rateMinMinor: pay.minMinor,
        rateMaxMinor: pay.maxMinor,
        rateCurrency: pay.currency,
        rateUnit: pay.rateUnit,
      };
}

/** True when two values are the same pay. A different unit or currency is a change. */
export function samePay(a: JobPay | null, b: JobPay | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.currency === b.currency &&
    a.rateUnit === b.rateUnit &&
    a.minMinor === b.minMinor &&
    a.maxMinor === b.maxMinor
  );
}

/** How the form calls a pay value. */
export type PayForm = 'single' | 'range' | 'up_to';

export function payForm(pay: JobPay): PayForm {
  if (pay.minMinor === null) return 'up_to';
  return pay.minMinor === pay.maxMinor ? 'single' : 'range';
}

/** The text experts see for this pay, using the shared formatter. */
export function payText(pay: JobPay | null): string {
  return formatPay(pay);
}
