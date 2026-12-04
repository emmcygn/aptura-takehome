import { describe, expect, it } from 'vitest';
import { buildSetupSteps, setupLead, setupProgress, type SetupSummary } from './setup-steps';

const setup = (changes: Partial<SetupSummary> = {}): SetupSummary => ({
  availability: { state: 'missing', confirmedAt: null },
  identity: { state: 'missing' },
  bank: { state: 'not_started' },
  terms: { state: 'missing' },
  ...changes,
});

describe('expert setup step rules', () => {
  it('gives Theo four fixed to-dos plus his invitation, without showing terms or a locked test', () => {
    const steps = buildSetupSteps({
      setup: setup(),
      invitations: [{ id: 'i1', status: 'pending', open: true, projectName: 'DCF task batch' }],
    });
    expect(steps.map(({ title }) => title)).toEqual([
      'Accept invite',
      'Availability',
      'ID check',
      'Bank details',
    ]);
    expect(steps.every(({ state }) => state === 'todo')).toBe(true);
    expect(steps.find(({ id }) => id === 'availability')?.unlock).toBe(
      'So we only offer work that fits your hours',
    );
    expect(steps.find(({ id }) => id === 'identity')?.unlock).toBe(
      'Needed before you can be paid (up to £0)',
    );
    expect(setupLead(steps)).toBe("4 steps and you're ready to be paid.");
  });

  it('puts Ines’s two refreshes first and collapses completed bank and terms last', () => {
    const steps = buildSetupSteps({
      setup: setup({
        availability: { state: 'stale', confirmedAt: '2026-09-25T00:00:00Z' },
        identity: { state: 'expired' },
        bank: { state: 'ready' },
        terms: { state: 'signed' },
      }),
      invitations: [{ id: 'i1', status: 'pending', open: true, projectName: 'DCF task batch' }],
    });
    expect(steps.map(({ state }) => state)).toEqual([
      'needs_refresh',
      'needs_refresh',
      'todo',
      'done',
      'done',
    ]);
    expect(steps.slice(0, 2).map(({ title }) => title)).toEqual(['Availability', 'ID check']);
    expect(setupProgress(steps)).toEqual({ done: 2, total: 5 });
  });

  it('orders refresh, to do, in progress and done, and names the job amount a test unlocks', () => {
    const steps = buildSetupSteps({
      setup: setup({
        availability: { state: 'stale', confirmedAt: null },
        bank: { state: 'ready' },
      }),
      assessments: [
        {
          applicationStepId: 's1',
          title: 'DCF test',
          jobTitle: 'DCF author',
          stepState: 'in_progress',
          startPath: '/test',
        },
      ],
      jobs: [{ title: 'DCF author', estimateMinor: 135_000, estimateCurrency: 'GBP' }],
    });
    expect(steps.map(({ state }) => state)).toEqual([
      'needs_refresh',
      'todo',
      'in_progress',
      'done',
    ]);
    expect(steps.find(({ id }) => id === 'test-s1')?.unlock).toBe('Unlocks £1,350');
  });

  it('keeps an accepted invitation test in Theo’s five-step count until it passes', () => {
    const steps = buildSetupSteps({
      setup: setup({
        projectTests: [
          {
            id: 'project-test',
            title: 'DCF critique',
            jobTitle: 'DCF author',
            state: 'available',
            startPath: '/assessments/start/project/p/a',
          },
        ],
      }),
      invitations: [{ id: 'i1', status: 'accepted', open: true, projectName: 'DCF task batch' }],
      jobs: [{ title: 'DCF author', estimateMinor: 135_000, estimateCurrency: 'GBP' }],
    });

    expect(steps.map(({ title }) => title)).toEqual([
      'Availability',
      'ID check',
      'Bank details',
      'Terms',
      'Test for DCF author',
    ]);
    expect(setupProgress(steps)).toEqual({ done: 0, total: 5 });
    expect(steps.at(-1)?.unlock).toBe('Unlocks £1,350');
  });

  it('uses the ready copy only when every visible step is done', () => {
    const steps = buildSetupSteps({
      setup: setup({
        availability: { state: 'current', confirmedAt: null },
        identity: { state: 'current' },
        bank: { state: 'ready' },
        terms: { state: 'signed' },
      }),
    });
    expect(setupLead(steps)).toBe(
      "You're ready to be paid. We pay once, when the work is complete.",
    );
  });
});
