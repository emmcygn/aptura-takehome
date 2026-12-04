import type { RateUnit } from './enums.js';

export interface SeedOffer {
  id: string;
  rateMinor: number;
  currency: string;
  rateUnit: RateUnit;
}

const unitLabels = {
  hour: 'per hour',
  day: 'per day',
  task: 'per task',
  case: 'per case',
  fixed: 'fixed fee',
} satisfies Record<RateUnit, string>;

function formatSeedAmount(rateMinor: number, currency: string): string {
  // These are the currencies used by the demo. The format is independent of locale and ICU.
  switch (currency) {
    case 'USD':
    case 'GBP':
      return (rateMinor / 100).toFixed(2);
    case 'JPY':
      return String(rateMinor);
    default:
      throw new Error('Unsupported seed offer currency');
  }
}

export function seedContractPay(offer: SeedOffer | null) {
  if (offer === null) return { offerId: null, mergeData: { pay_terms: '' } };

  const { id, rateMinor, currency, rateUnit } = offer;
  const amount = formatSeedAmount(rateMinor, currency);
  const fee = `Fees for this engagement: ${currency} ${amount} ${unitLabels[rateUnit]}.`;
  const payTerms =
    rateUnit === 'task' || rateUnit === 'case'
      ? `${fee} This rate does not guarantee any volume of work.`
      : fee;

  return {
    offerId: id,
    mergeData: { rate_minor: rateMinor, currency, rate_unit: rateUnit, pay_terms: payTerms },
  };
}
