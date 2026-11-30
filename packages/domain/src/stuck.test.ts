import { describe, expect, it } from 'vitest';
import { APPLICATION_STATUSES } from '@aptura/db';
import { stuckReason, type StuckStep } from './stuck.js';

const now = new Date('2026-06-02T12:00:00Z');
const since = new Date('2026-06-01T09:30:00Z'); // 26.5h earlier

const app = (status: Parameters<typeof stuckReason>[0]['status']) => ({ status, since });

const done = (kind: StuckStep['kind']): StuckStep => ({ kind, state: 'passed' });

describe('stuckReason', () => {
  it('returns null for terminal statuses and staffed', () => {
    for (const s of ['declined', 'withdrawn', 'staffed'] as const) {
      expect(stuckReason(app(s), [], now)).toBeNull();
    }
  });

  it('computes whole ageHours from since', () => {
    const r = stuckReason(app('draft'), [{ kind: 'cv', state: 'available' }], now);
    expect(r?.ageHours).toBe(26);
  });

  it('submitted with an open expert step waits on the expert', () => {
    const r = stuckReason(
      app('submitted'),
      [done('cv'), { kind: 'details', state: 'available' }],
      now,
    );
    expect(r).toEqual({ stepKind: 'details', waitingOn: 'expert', ageHours: 26 });
  });

  it('never returns a negative age', () => {
    const r = stuckReason({ status: 'draft', since: new Date('2026-06-03T00:00:00Z') }, [], now);
    expect(r?.ageHours).toBe(0);
  });

  it('draft waits on the expert for the current step', () => {
    const r = stuckReason(
      app('draft'),
      [
        done('cv'),
        { kind: 'details', state: 'available' },
        { kind: 'assessment', state: 'locked' },
      ],
      now,
    );
    expect(r).toEqual({ stepKind: 'details', waitingOn: 'expert', ageHours: 26 });
  });

  it('draft with all steps done waits on the expert to submit', () => {
    expect(stuckReason(app('draft'), [done('cv')], now)).toEqual({
      stepKind: null,
      waitingOn: 'expert',
      ageHours: 26,
    });
  });

  it('submitted with all steps done waits on ops', () => {
    expect(stuckReason(app('submitted'), [done('cv'), done('details')], now)).toEqual({
      stepKind: null,
      waitingOn: 'ops',
      ageHours: 26,
    });
  });

  it('a step awaiting ops review waits on ops', () => {
    const r = stuckReason(
      app('in_assessment'),
      [done('cv'), { kind: 'assessment', state: 'in_progress', awaiting: 'ops' }],
      now,
    );
    expect(r).toEqual({ stepKind: 'assessment', waitingOn: 'ops', ageHours: 26 });
  });

  it('a step with a pending background job waits on the system', () => {
    const r = stuckReason(
      app('draft'),
      [{ kind: 'cv', state: 'in_progress', awaiting: 'system' }],
      now,
    );
    expect(r).toEqual({ stepKind: 'cv', waitingOn: 'system', ageHours: 26 });
  });

  it('a failed step waits on ops for the decision', () => {
    const r = stuckReason(
      app('in_assessment'),
      [done('cv'), { kind: 'assessment', state: 'failed' }],
      now,
    );
    expect(r).toEqual({ stepKind: 'assessment', waitingOn: 'ops', ageHours: 26 });
  });

  it('passed waits on ops to send an offer', () => {
    expect(stuckReason(app('passed'), [done('cv')], now)).toEqual({
      stepKind: null,
      waitingOn: 'ops',
      ageHours: 26,
    });
  });

  it('offered waits on the expert to answer the offer', () => {
    expect(stuckReason(app('offered'), [], now)).toEqual({
      stepKind: null,
      waitingOn: 'expert',
      ageHours: 26,
    });
  });

  it('onboarding waits on the expert for the current step', () => {
    const r = stuckReason(
      app('onboarding'),
      [
        { kind: 'identity', state: 'available' },
        { kind: 'contract', state: 'locked' },
      ],
      now,
    );
    expect(r).toEqual({ stepKind: 'identity', waitingOn: 'expert', ageHours: 26 });
  });

  it('onboarding with all steps done waits on the system to mark ready', () => {
    expect(stuckReason(app('onboarding'), [done('identity')], now)).toEqual({
      stepKind: null,
      waitingOn: 'system',
      ageHours: 26,
    });
  });

  it('ready waits on ops to staff the expert', () => {
    expect(stuckReason(app('ready'), [done('cv')], now)).toEqual({
      stepKind: null,
      waitingOn: 'ops',
      ageHours: 26,
    });
  });

  it('answers (or null) for every status without throwing', () => {
    for (const s of APPLICATION_STATUSES) {
      expect(() => stuckReason(app(s), [], now)).not.toThrow();
    }
  });
});
