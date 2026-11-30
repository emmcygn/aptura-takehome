import { describe, expect, it } from 'vitest';
import { resolveSteps, type CarriedResult, type JobStepInput } from './steps.js';

const now = new Date('2026-06-01T00:00:00Z');
const future = new Date('2027-01-01T00:00:00Z');
const past = new Date('2026-01-01T00:00:00Z');

const jobSteps: JobStepInput[] = [
  { id: 's-cv', position: 1, kind: 'cv' },
  { id: 's-details', position: 2, kind: 'details' },
  { id: 's-quiz', position: 3, kind: 'assessment', assessmentId: 'a1' },
];

const carried = (over: Partial<CarriedResult> = {}): CarriedResult => ({
  kind: 'cv',
  passed: true,
  completedAt: past,
  expiresAt: future,
  ...over,
});

const states = (r: ReturnType<typeof resolveSteps>) => r.map((x) => x.state);

describe('resolveSteps', () => {
  it('makes the first step available and locks the rest', () => {
    const r = resolveSteps(jobSteps, [], [], now);
    expect(states(r)).toEqual(['available', 'locked', 'locked']);
    expect(r.every((x) => !x.carriedOver)).toBe(true);
  });

  it('returns steps ordered by position regardless of input order', () => {
    const r = resolveSteps([...jobSteps].reverse(), [], [], now);
    expect(r.map((x) => x.jobStepId)).toEqual(['s-cv', 's-details', 's-quiz']);
  });

  it('unlocks the next step only when the previous one is passed', () => {
    const r = resolveSteps(jobSteps, [], [{ jobStepId: 's-cv', state: 'passed' }], now);
    expect(states(r)).toEqual(['passed', 'available', 'locked']);
  });

  it('treats waived like passed for unlocking', () => {
    const r = resolveSteps(jobSteps, [], [{ jobStepId: 's-cv', state: 'waived' }], now);
    expect(states(r)).toEqual(['waived', 'available', 'locked']);
  });

  it('keeps the in-progress state on the current step', () => {
    const r = resolveSteps(jobSteps, [], [{ jobStepId: 's-cv', state: 'in_progress' }], now);
    expect(states(r)).toEqual(['in_progress', 'locked', 'locked']);
  });

  it('keeps a failed step as current and blocks later steps', () => {
    const r = resolveSteps(
      jobSteps,
      [],
      [
        { jobStepId: 's-cv', state: 'passed' },
        { jobStepId: 's-details', state: 'failed' },
      ],
      now,
    );
    expect(states(r)).toEqual(['passed', 'failed', 'locked']);
  });

  it('does not let a later step run ahead of an unfinished one', () => {
    const r = resolveSteps(jobSteps, [], [{ jobStepId: 's-quiz', state: 'in_progress' }], now);
    expect(states(r)).toEqual(['available', 'locked', 'locked']);
  });

  it('skips a step with a valid carried-over result', () => {
    const r = resolveSteps(jobSteps, [carried()], [], now);
    expect(r[0]).toEqual({ jobStepId: 's-cv', state: 'passed', carriedOver: true });
    expect(states(r)).toEqual(['passed', 'available', 'locked']);
  });

  it('accepts a carried-over result that never expires', () => {
    const r = resolveSteps(jobSteps, [carried({ expiresAt: null })], [], now);
    expect(r[0]?.carriedOver).toBe(true);
  });

  it('ignores an expired carried-over result', () => {
    const r = resolveSteps(jobSteps, [carried({ expiresAt: past })], [], now);
    expect(r[0]).toEqual({ jobStepId: 's-cv', state: 'available', carriedOver: false });
  });

  it('ignores a carried-over result that expires exactly now', () => {
    const r = resolveSteps(jobSteps, [carried({ expiresAt: now })], [], now);
    expect(r[0]?.carriedOver).toBe(false);
  });

  it('keeps a stored waived state over a carried result', () => {
    const r = resolveSteps(jobSteps, [carried()], [{ jobStepId: 's-cv', state: 'waived' }], now);
    expect(r[0]).toEqual({ jobStepId: 's-cv', state: 'waived', carriedOver: false });
  });

  it('uses the most recent matching result: a newer failure beats an older pass', () => {
    const older = carried({ completedAt: new Date('2026-02-01T00:00:00Z') });
    const newer = carried({ passed: false, completedAt: new Date('2026-03-01T00:00:00Z') });
    expect(resolveSteps(jobSteps, [older, newer], [], now)[0]?.carriedOver).toBe(false);
    expect(resolveSteps(jobSteps, [newer, older], [], now)[0]?.carriedOver).toBe(false);
  });

  it('uses the most recent matching result: a newer pass beats an older failure', () => {
    const older = carried({ passed: false, completedAt: new Date('2026-02-01T00:00:00Z') });
    const newer = carried({ completedAt: new Date('2026-03-01T00:00:00Z') });
    expect(resolveSteps(jobSteps, [newer, older], [], now)[0]?.carriedOver).toBe(true);
  });

  it('ignores a carried-over result that did not pass', () => {
    const r = resolveSteps(jobSteps, [carried({ passed: false })], [], now);
    expect(r[0]?.carriedOver).toBe(false);
  });

  it('matches assessment steps by assessmentId as well as kind', () => {
    const wrong = carried({ kind: 'assessment', assessmentId: 'other' });
    const right = carried({ kind: 'assessment', assessmentId: 'a1' });
    expect(resolveSteps(jobSteps, [wrong], [], now)[2]?.carriedOver).toBe(false);
    expect(resolveSteps(jobSteps, [right], [], now)[2]?.carriedOver).toBe(true);
  });

  it('matches project_test steps by assessmentId too', () => {
    const steps: JobStepInput[] = [
      { id: 'p', position: 1, kind: 'project_test', assessmentId: 'pt1' },
    ];
    const hit = carried({ kind: 'project_test', assessmentId: 'pt1' });
    const miss = carried({ kind: 'project_test', assessmentId: null });
    expect(resolveSteps(steps, [hit], [], now)[0]?.carriedOver).toBe(true);
    expect(resolveSteps(steps, [miss], [], now)[0]?.carriedOver).toBe(false);
  });

  it('keeps a later carried-over step passed while an earlier step is open', () => {
    const r = resolveSteps(
      jobSteps,
      [carried({ kind: 'assessment', assessmentId: 'a1' })],
      [],
      now,
    );
    expect(states(r)).toEqual(['available', 'locked', 'passed']);
    expect(r[2]?.carriedOver).toBe(true);
  });

  it('returns an empty list for a job with no steps', () => {
    expect(resolveSteps([], [], [], now)).toEqual([]);
  });
});
