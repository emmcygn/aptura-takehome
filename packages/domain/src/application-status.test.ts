import { describe, expect, it } from 'vitest';
import { APPLICATION_STATUSES, type ApplicationStatus } from '@aptura/db';
import { TRANSITIONS, canTransition, nextStatus } from './application-status.js';
import { resolveSteps } from './steps.js';

const ALLOWED: [ApplicationStatus, ApplicationStatus][] = [
  ['draft', 'submitted'],
  ['draft', 'withdrawn'],
  ['submitted', 'in_assessment'],
  ['submitted', 'passed'],
  ['submitted', 'declined'],
  ['submitted', 'withdrawn'],
  ['in_assessment', 'passed'],
  ['in_assessment', 'declined'],
  ['in_assessment', 'withdrawn'],
  ['passed', 'offered'],
  ['passed', 'declined'],
  ['passed', 'withdrawn'],
  ['offered', 'onboarding'],
  ['offered', 'declined'],
  ['offered', 'withdrawn'],
  ['onboarding', 'ready'],
  ['onboarding', 'declined'],
  ['onboarding', 'withdrawn'],
  ['ready', 'staffed'],
  ['ready', 'withdrawn'],
  ['staffed', 'ready'],
];

describe('canTransition', () => {
  it('allows exactly the listed edges and nothing else', () => {
    const allowed = new Set(ALLOWED.map(([a, b]) => `${a}>${b}`));
    for (const from of APPLICATION_STATUSES) {
      for (const to of APPLICATION_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it('has a table row for every status', () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...APPLICATION_STATUSES].sort());
  });

  it('declined and withdrawn are terminal', () => {
    for (const to of APPLICATION_STATUSES) {
      expect(canTransition('declined', to)).toBe(false);
      expect(canTransition('withdrawn', to)).toBe(false);
    }
  });

  it('staffed can only go back to ready', () => {
    const out = APPLICATION_STATUSES.filter((to) => canTransition('staffed', to));
    expect(out).toEqual(['ready']);
  });

  it('withdrawn is reachable from every non-terminal status except staffed', () => {
    for (const from of [
      'draft',
      'submitted',
      'in_assessment',
      'passed',
      'offered',
      'onboarding',
      'ready',
    ] as const) {
      expect(canTransition(from, 'withdrawn')).toBe(true);
    }
    expect(canTransition('staffed', 'withdrawn')).toBe(false);
  });

  it('never allows a status to transition to itself', () => {
    for (const s of APPLICATION_STATUSES) expect(canTransition(s, s)).toBe(false);
  });
});

describe('nextStatus', () => {
  it('moves submitted to in_assessment when the job has an assessment step', () => {
    expect(
      nextStatus({ status: 'submitted' }, [
        { kind: 'cv', state: 'passed' },
        { kind: 'assessment', state: 'available' },
      ]),
    ).toBe('in_assessment');
  });

  it('moves submitted to in_assessment when the only step is an unfinished project test', () => {
    expect(
      nextStatus({ status: 'submitted' }, [{ kind: 'project_test', state: 'available' }]),
    ).toBe('in_assessment');
  });

  it('moves submitted to in_assessment when the assessment is done and the project test is open', () => {
    expect(
      nextStatus({ status: 'submitted' }, [
        { kind: 'assessment', state: 'passed' },
        { kind: 'project_test', state: 'in_progress' },
      ]),
    ).toBe('in_assessment');
  });

  it('keeps submitted when the job has no assessment step (ops decides)', () => {
    expect(nextStatus({ status: 'submitted' }, [{ kind: 'cv', state: 'passed' }])).toBe(
      'submitted',
    );
  });

  it('moves onboarding to ready once every step is passed or waived', () => {
    expect(
      nextStatus({ status: 'onboarding' }, [
        { kind: 'identity', state: 'passed' },
        { kind: 'contract', state: 'waived' },
      ]),
    ).toBe('ready');
  });

  it('keeps onboarding while a step is open', () => {
    expect(
      nextStatus({ status: 'onboarding' }, [
        { kind: 'identity', state: 'passed' },
        { kind: 'contract', state: 'available' },
      ]),
    ).toBe('onboarding');
  });

  it('keeps onboarding when there are no steps (no evidence)', () => {
    expect(nextStatus({ status: 'onboarding' }, [])).toBe('onboarding');
  });

  it('keeps submitted when every assessment step is already done (ops decides)', () => {
    expect(
      nextStatus({ status: 'submitted' }, [
        { kind: 'cv', state: 'passed' },
        { kind: 'assessment', state: 'passed' },
        { kind: 'project_test', state: 'waived' },
      ]),
    ).toBe('submitted');
    expect(nextStatus({ status: 'submitted' }, [{ kind: 'assessment', state: 'waived' }])).toBe(
      'submitted',
    );
  });

  it('keeps submitted when the assessment is waived and the project test is carried over', () => {
    const projectTest = {
      id: 'test',
      position: 1,
      kind: 'project_test',
      assessmentId: 'pt1',
    } as const;
    const resolved = resolveSteps(
      [projectTest],
      [
        {
          kind: projectTest.kind,
          assessmentId: projectTest.assessmentId,
          passed: true,
          completedAt: new Date('2026-06-01T00:00:00Z'),
          expiresAt: null,
        },
      ],
      [],
      new Date('2026-06-02T00:00:00Z'),
    );

    expect(resolved).toEqual([{ jobStepId: 'test', state: 'passed', carriedOver: true }]);
    expect(
      nextStatus({ status: 'submitted' }, [
        { kind: 'assessment', state: 'waived' },
        ...resolved.map(({ state }) => ({ kind: projectTest.kind, state })),
      ]),
    ).toBe('submitted');
  });

  it('never auto-advances ops decisions', () => {
    for (const status of [
      'draft',
      'in_assessment',
      'passed',
      'offered',
      'ready',
      'staffed',
      'declined',
      'withdrawn',
    ] as const) {
      expect(nextStatus({ status }, [{ kind: 'cv', state: 'passed' }])).toBe(status);
    }
  });

  it('only returns the same status or one reachable by canTransition', () => {
    for (const status of APPLICATION_STATUSES) {
      const next = nextStatus({ status }, [{ kind: 'assessment', state: 'passed' }]);
      expect(next === status || canTransition(status, next)).toBe(true);
    }
  });
});
