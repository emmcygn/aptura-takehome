import { expect, it } from 'vitest';
import { groupCurrencyTotals } from './earnings.js';

it('groups earnings without mixing currencies', () => {
  expect(
    groupCurrencyTotals([
      { currency: 'USD', minor: 500 },
      { currency: 'GBP', minor: 1_000 },
      { currency: 'USD', minor: 700 },
    ]),
  ).toEqual([
    { currency: 'GBP', minor: 1_000 },
    { currency: 'USD', minor: 1_200 },
  ]);
});
