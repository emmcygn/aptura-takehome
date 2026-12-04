import { describe, expect, it } from 'vitest';
import { estimateJobMinor } from './estimate.js';

const base = {
  rateMinor: 9_000,
  rateUnit: 'hour',
  expectedUnits: 15,
  weeklyHoursAvailable: 20,
  projectEndsOn: '2026-12-25',
  now: new Date('2026-12-04T12:00:00Z'),
};

describe('the earnings estimate for one job', () => {
  it('uses expected units for hourly work', () => {
    expect(estimateJobMinor(base)).toBe(135_000);
  });

  it('falls back to capped weekly availability and two weeks', () => {
    expect(estimateJobMinor({ ...base, expectedUnits: null, weeklyHoursAvailable: 50 })).toBe(
      720_000,
    );
    expect(estimateJobMinor({ ...base, expectedUnits: null, weeklyHoursAvailable: null })).toBe(
      180_000,
    );
  });

  it('does not estimate task-priced work without explicit units', () => {
    expect(estimateJobMinor({ ...base, expectedUnits: null, rateUnit: 'task' })).toBeNull();
  });

  it('uses the supplied own-terms rate instead of an advertised maximum', () => {
    expect(estimateJobMinor({ ...base, rateMinor: 7_750 })).toBe(116_250);
  });
});
