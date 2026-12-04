import { describe, expect, it } from 'vitest';
import { listedPotentialRows } from './earnings.page';

describe('earnings potential rows', () => {
  it('counts and lists the same estimated jobs', () => {
    const listed = listedPotentialRows([
      { title: 'DCF author', estimateMinor: 135_000 },
      { title: 'Paid per task', estimateMinor: null },
      { title: 'Model auditor', estimateMinor: 126_000 },
    ]);

    expect(listed.map(({ title }) => title)).toEqual(['DCF author', 'Model auditor']);
    expect(listed).toHaveLength(2);
  });
});
