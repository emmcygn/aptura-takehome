import { expect, it } from 'vitest';
import { roleLines } from './role-summary';

it('lists the role lines in the email order and leaves out missing ones', () => {
  expect(
    roleLines({
      projectName: 'Oncology trial protocol review',
      roleTitle: 'Protocol reviewer',
      description: '  ',
      domains: ['oncology', 'clinical trials'],
      hoursPerWeek: 10,
      startsOn: '2027-01-10',
      endsOn: null,
      pay: { rateMinor: 9_500, currency: 'GBP', rateUnit: 'hour' },
    }),
  ).toEqual([
    ['Role', 'Protocol reviewer'],
    ['Project', 'Oncology trial protocol review'],
    ['Field', 'oncology, clinical trials'],
    ['Time', 'About 10 hours a week'],
    ['Starts', '10 Jan 2027'],
    ['Pay', '£95 per hour'],
  ]);
  expect(roleLines({ projectName: 'Only a name' })).toEqual([['Project', 'Only a name']]);
});
