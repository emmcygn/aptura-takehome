import { describe, expect, it } from 'vitest';
import { chooseTestStepState } from '../../core/steps.js';

const selected = {
  id: 'attempt',
  state: 'decided' as const,
  startedAt: '2026-12-01T00:00:00.001123Z',
  submittedAt: '2026-12-01T00:00:01.001123Z',
  decidedAt: '2026-12-01T00:00:02.001123Z',
  expiresAt: '2026-12-02T00:00:02.001123Z',
  passed: true,
  score: 90,
};
const baseline = {
  source: { kind: 'baseline' as const, id: 'baseline' },
  status: 'passed' as const,
  decidedAt: '2026-12-01T00:00:02.001122Z',
  expiresAt: null,
  score: null,
};

it('keeps exact clocks and expires a live pass at equality', () => {
  expect(
    chooseTestStepState(selected, baseline, '2026-12-02T00:00:02.001122Z', true),
  ).toMatchObject({
    status: 'passed',
    completedAt: selected.decidedAt,
    resultAttemptId: 'attempt',
  });
  expect(chooseTestStepState(selected, baseline, selected.expiresAt, true)).toMatchObject({
    status: 'available',
    resultAttemptId: null,
    completedAt: null,
  });
});

it('carries a pass only when it beats the competing attempt and is valid', () => {
  const open = { id: 'attempt', state: 'open' as const, startedAt: selected.startedAt };
  const asOf = '2026-12-01T00:00:03.000000Z';
  expect(chooseTestStepState(open, baseline, asOf, true)).toMatchObject({
    status: 'passed',
    carriedOver: true,
    resultBaselineId: 'baseline',
  });
  expect(
    chooseTestStepState(open, { ...baseline, decidedAt: selected.startedAt }, asOf, true),
  ).toMatchObject({ status: 'in_progress', carriedOver: false, resultBaselineId: null });
  expect(chooseTestStepState(null, { ...baseline, expiresAt: asOf }, asOf, false)).toMatchObject({
    status: 'locked',
    carriedOver: false,
  });
});

it('restores availability after a sitting ends without a result', () => {
  expect(
    chooseTestStepState(
      { id: 'attempt', state: 'no_result', startedAt: selected.startedAt },
      null,
      selected.expiresAt,
      true,
    ),
  ).toMatchObject({
    status: 'available',
    startedAt: null,
    submittedAt: null,
    completedAt: null,
    score: null,
  });
});

describe('when the newest decision is a pass from another source that has expired', () => {
  const beforeExpiry = '2026-12-02T09:00:00.000455Z';
  const expiry = '2026-12-02T09:00:00.000456Z';
  const afterExpiry = '2026-12-02T09:00:00.000457Z';
  const earlier = '2026-12-01T00:00:02.001122Z';
  const later = '2026-12-01T00:00:02.001124Z';
  const own = { ...selected, expiresAt: null };
  const open = {
    status: 'available',
    carriedOver: false,
    resultAttemptId: null,
    resultBaselineId: null,
    score: null,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
  };
  const keepsOwn = { status: 'passed', carriedOver: false, resultAttemptId: own.id };
  const pass = (
    kind: 'attempt' | 'baseline',
    decidedAt: string = later,
    id = 'another-source',
  ) => ({
    source: { kind, id },
    status: 'passed' as const,
    score: 92,
    decidedAt,
    expiresAt: expiry,
  });

  describe.each(['attempt', 'baseline'] as const)('from another %s', (kind) => {
    it.each([
      ['never expires', null],
      ['expires later', '2027-01-01T00:00:00.000000Z'],
    ])('opens the step from the exact expiry when its own pass %s', (_name, expiresAt) => {
      const attempt = { ...own, expiresAt };
      expect(chooseTestStepState(attempt, pass(kind), beforeExpiry, true)).toMatchObject({
        status: 'passed',
        carriedOver: true,
      });
      for (const asOf of [expiry, afterExpiry]) {
        expect(chooseTestStepState(attempt, pass(kind), asOf, true)).toEqual(open);
        expect(chooseTestStepState(attempt, pass(kind), asOf, false)).toEqual({
          ...open,
          status: 'locked',
        });
      }
    });

    it('opens the step when both were decided at the same microsecond', () => {
      const tied = pass(kind, own.decidedAt);
      // Until it expires, a tied pass doesn't replace the step's own.
      expect(chooseTestStepState(own, tied, beforeExpiry, true)).toMatchObject(keepsOwn);
      expect(chooseTestStepState(own, tied, expiry, true)).toEqual(open);
    });

    it('keeps its own pass when the other one was decided a microsecond earlier', () => {
      expect(chooseTestStepState(own, pass(kind, earlier), expiry, true)).toMatchObject(keepsOwn);
    });

    it('keeps its own fail', () => {
      expect(
        chooseTestStepState({ ...own, passed: false, score: 30 }, pass(kind), expiry, true),
      ).toMatchObject({ status: 'failed', resultAttemptId: own.id, score: 30 });
    });

    it('keeps its own pass after a newer fail', () => {
      const fail = { ...pass(kind), status: 'failed' as const, score: 30, expiresAt: null };
      expect(chooseTestStepState(own, fail, expiry, true)).toMatchObject(keepsOwn);
    });

    it.each([
      [{ state: 'open' as const }, 'in_progress'],
      [{ state: 'waiting' as const, submittedAt: selected.submittedAt }, 'in_progress'],
      [{ state: 'no_result' as const }, 'available'],
    ])('does not change an undecided sitting: %o', (sitting, status) => {
      const attempt = { id: own.id, startedAt: own.startedAt, ...sitting };
      expect(chooseTestStepState(attempt, pass(kind), expiry, true).status).toBe(status);
    });
  });

  it('only treats a different kind and ID as another source', () => {
    expect(chooseTestStepState(own, pass('attempt', later, own.id), expiry, true)).toMatchObject(
      keepsOwn,
    );
    // A baseline is another source, even if its ID is the same.
    expect(chooseTestStepState(own, pass('baseline', later, own.id), expiry, true)).toEqual(open);
  });
});

it('keeps a later step locked until its prerequisites have a current result', () => {
  expect(chooseTestStepState(null, baseline, '2026-12-01T00:00:03.000000Z', false)).toMatchObject({
    status: 'locked',
    resultBaselineId: null,
    completedAt: null,
  });
});
