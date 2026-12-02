import { formatPay, type OfferPay } from '@aptura/domain';
import type { AgreedTerms } from '../../contracts/staffing.js';

export const NO_VOLUME_PROMISE =
  'A rate per task or case is not a promise of how much work there will be.';

const NOT_SPECIFIED = 'Not specified';

const calendarDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

/** Only the agreed terms from a longer row, such as an offer or a consent. */
export function pickTerms(row: AgreedTerms): AgreedTerms {
  const { rateMinor, currency, rateUnit, hoursPerWeek, startsOn } = row;
  return { rateMinor, currency, rateUnit, hoursPerWeek, startsOn };
}

/** `€110 per task (EUR)`: formatPay's text, then the currency code. */
export function payTermsText(pay: OfferPay): string {
  return `${formatPay(pay)} (${pay.currency})`;
}

/**
 * One offer's or invitation's terms as plain text: pay, estimated hours, start
 * date, and the promise sentence for task and case pay only. This is saved as
 * what the expert agreed to, so changing it only affects new agreements.
 */
export function agreedTermsText(terms: AgreedTerms): string {
  const { rateUnit, hoursPerWeek, startsOn } = terms;
  const startDate =
    startsOn === null ? NOT_SPECIFIED : calendarDate.format(new Date(`${startsOn}T00:00:00Z`));
  return [
    `Pay: ${payTermsText(terms)}`,
    `Estimated hours per week: ${hoursPerWeek ?? NOT_SPECIFIED}`,
    `Start date: ${startDate}`,
    ...(rateUnit === 'task' || rateUnit === 'case' ? [NO_VOLUME_PROMISE] : []),
  ].join('\n');
}
