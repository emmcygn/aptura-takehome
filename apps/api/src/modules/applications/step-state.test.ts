import { expect, it } from 'vitest';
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

it('keeps a later step locked until its prerequisites have a current result', () => {
  expect(chooseTestStepState(null, baseline, '2026-12-01T00:00:03.000000Z', false)).toMatchObject({
    status: 'locked',
    resultBaselineId: null,
    completedAt: null,
  });
});
