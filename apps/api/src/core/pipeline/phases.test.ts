import { APPLICATION_STATUSES, STEP_KINDS } from '@aptura/db/enums';
import { describe, expect, it } from 'vitest';
import { isFrozen, openPhase, phaseOf, visibleState } from './phases.js';

// L = locked until its phase, O = open, F = frozen.
// Columns: cv, details, assessment, identity, contract, project_test.
const KINDS = ['cv', 'details', 'assessment', 'identity', 'contract', 'project_test'] as const;
const EXPECTED = {
  draft: 'OOLLLL',
  submitted: 'FFOLLL',
  in_assessment: 'FFOLLL',
  passed: 'FFFLLL',
  offered: 'FFFLLL',
  onboarding: 'FFFOOO',
  ready: 'FFFFFF',
  staffed: 'FFFFFF',
  declined: 'FFFFFF',
  withdrawn: 'FFFFFF',
} as const;

describe('step phases', () => {
  it('lists every status and kind', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...APPLICATION_STATUSES].sort());
    expect([...KINDS].sort()).toEqual([...STEP_KINDS].sort());
  });

  it.each(APPLICATION_STATUSES)('opens and freezes the right steps at %s', (status) => {
    const actual = KINDS.map((kind) => {
      if (openPhase(status) === phaseOf(kind)) return 'O';
      return isFrozen(status, kind) ? 'F' : 'L';
    }).join('');
    expect(actual).toBe(EXPECTED[status]);
  });

  it.each(APPLICATION_STATUSES)('never both opens and freezes a step at %s', (status) => {
    for (const kind of KINDS) {
      expect(openPhase(status) === phaseOf(kind) && isFrozen(status, kind)).toBe(false);
    }
  });

  it('hides work that cannot be done yet, and keeps results', () => {
    expect(visibleState('offered', 'identity', 'available')).toBe('locked');
    expect(visibleState('onboarding', 'identity', 'available')).toBe('available');
    expect(visibleState('withdrawn', 'assessment', 'in_progress')).toBe('locked');
    for (const state of ['passed', 'failed', 'waived'] as const) {
      expect(visibleState('declined', 'assessment', state)).toBe(state);
    }
  });
});
