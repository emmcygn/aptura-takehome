import { describe, expect, it } from 'vitest';
import { getAttemptCutoff, hasAttemptReachedCutoff, toAttemptProgress } from './attempts.js';

describe('attempt cutoff', () => {
  it('starts the cutoff exactly five seconds after the saved due time', () => {
    const due = new Date('2026-12-01T12:00:00.123Z');
    expect(getAttemptCutoff(due)?.toISOString()).toBe('2026-12-01T12:00:05.123Z');
    expect(due.toISOString()).toBe('2026-12-01T12:00:00.123Z');
  });

  it('keeps untimed attempts without a cutoff', () => {
    expect(getAttemptCutoff(null)).toBeNull();
  });
});

describe('saved progress', () => {
  const at = new Date('2026-12-01T12:00:00.123Z');
  const fields = {
    attemptId: 'attempt',
    assessmentId: 'assessment',
    versionId: 'version',
    assessmentKind: 'quiz' as const,
    attemptNumber: 1,
    startedAt: at,
    dueAt: null,
    submittedAt: null,
    decidedAt: null,
    endedAt: null,
    awaiting: null,
    endReason: null,
    failureCode: null,
    passed: null,
    score: null,
    resultValidDays: null,
  };

  it('uses the exact cutoff at equality', () => {
    expect(hasAttemptReachedCutoff(at, new Date(at.getTime() + 4_999))).toBe(false);
    expect(hasAttemptReachedCutoff(at, new Date(at.getTime() + 5_000))).toBe(true);
    expect(hasAttemptReachedCutoff(null, at)).toBe(false);
  });

  it('keeps the saved wait for ops after marking failure', () => {
    expect(
      toAttemptProgress({
        ...fields,
        status: 'submitted',
        awaiting: 'ops',
        failureCode: 'marking_failed',
        endReason: 'time_limit',
        endedAt: at,
        submittedAt: at,
      }),
    ).toMatchObject({
      state: 'waiting',
      awaiting: 'ops',
      failureCode: 'marking_failed',
      endReason: 'time_limit',
    });
  });

  it('distinguishes legacy expired decisions from an end without a result', () => {
    expect(
      toAttemptProgress({
        ...fields,
        status: 'expired',
        passed: true,
        decidedAt: at,
        endReason: 'time_limit',
        endedAt: at,
      }),
    ).toMatchObject({ state: 'decided', score: null, decidedAt: at });
    expect(
      toAttemptProgress({
        ...fields,
        status: 'expired',
        endReason: 'consent_withdrawn',
        endedAt: at,
      }),
    ).toMatchObject({ state: 'no_result', endReason: 'access_ended', endedAt: at });
  });
});
