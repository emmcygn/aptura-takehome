import { expect, it } from 'vitest';
import type { RateUnit } from './enums.js';
import { seedContractPay } from './seed-contract-pay.js';

const cases = [
  ['hour', 'USD', 105, 'USD 1.05 per hour'],
  ['hour', 'GBP', 7500, 'GBP 75.00 per hour'],
  ['day', 'USD', 10000, 'USD 100.00 per day'],
  ['task', 'JPY', 32000, 'JPY 32000 per task'],
  ['case', 'USD', 5, 'USD 0.05 per case'],
  ['fixed', 'USD', 0, 'USD 0.00 fixed fee'],
] as const satisfies readonly (readonly [RateUnit, string, number, string])[];

it.each(cases)(
  'records %s pay in the merge data and readable clause',
  (rateUnit, currency, rateMinor, amount) => {
    const clause = `Fees for this engagement: ${amount}.`;
    const volume = 'This rate does not guarantee any volume of work.';
    expect(seedContractPay({ id: 'offer-id', rateMinor, currency, rateUnit })).toEqual({
      offerId: 'offer-id',
      mergeData: {
        rate_minor: rateMinor,
        currency,
        rate_unit: rateUnit,
        pay_terms: rateUnit === 'task' || rateUnit === 'case' ? `${clause} ${volume}` : clause,
      },
    });
  },
);

it('has no pay terms when there is no offer', () => {
  expect(seedContractPay(null)).toEqual({ offerId: null, mergeData: { pay_terms: '' } });
});

it('rejects an unsupported seed currency instead of guessing its minor unit', () => {
  expect(() =>
    seedContractPay({ id: 'offer-id', rateMinor: 100, currency: 'XXX', rateUnit: 'hour' }),
  ).toThrow('Unsupported seed offer currency');
});
