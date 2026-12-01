import { assessmentAttemptCutoffSql } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { getAttemptCutoff, hasAttemptReachedCutoff, toAttemptProgress } from './attempts.js';

describe('attempt cutoff', () => {
  it('starts the cutoff exactly five seconds after the saved due time', () => {
    const due = new Date('2026-12-01T12:00:00.123Z');
    expect(getAttemptCutoff(due)?.toISOString()).toBe('2026-12-01T12:00:05.123Z');
    expect(due.toISOString()).toBe('2026-12-01T12:00:00.123Z');
  });

  it('keeps a saved microsecond cutoff open through the preceding millisecond', () => {
    const due = '2026-12-01T12:00:00.123456Z';
    expect(hasAttemptReachedCutoff(due, new Date('2026-12-01T12:00:05.123Z'))).toBe(false);
    expect(hasAttemptReachedCutoff(due, new Date('2026-12-01T12:00:05.124Z'))).toBe(true);
  });

  it.each([
    ['0001-01-01T00:00:00.000001Z', '0001-01-01T00:00:05.001Z'],
    ['2026-12-01T12:00:00.123000Z', '2026-12-01T12:00:05.123Z'],
    ['9999-12-31T23:59:59.999999Z', '+010000-01-01T00:00:05.000Z'],
  ])('rounds the UTC cutoff for %s to %s', (due, expected) => {
    expect(getAttemptCutoff(due)?.toISOString()).toBe(expected);
  });

  it.each([
    '2026-12-01T12:00:00.123456+00',
    '2026-12-01T07:00:00.123456-05:00',
    '2026-12-01T17:30:00.123456+05:30',
    '2026-12-01T12:00:00.123Z',
    '2026-02-30T12:00:00.123456Z',
    'infinity',
    '-infinity',
    '0000-12-31T23:59:59.999999Z',
    '+010000-01-01T00:00:00.000000Z',
  ])('rejects noncanonical cutoff text %s', (due) => {
    expect(() => getAttemptCutoff(due)).toThrow(RangeError);
  });

  it('rejects invalid and out-of-range Date inputs', () => {
    for (const due of [new Date(NaN), new Date('0000-01-01'), new Date('+010000-01-01')]) {
      expect(() => getAttemptCutoff(due)).toThrow(RangeError);
    }
  });

  it('casts a bound text operand in the SQL cutoff', () => {
    const due = '2026-12-01T12:00:00.123456Z';
    const query = new PgDialect().sqlToQuery(assessmentAttemptCutoffSql(sql`${due}`));
    expect(query.sql).toContain('$1)::timestamptz');
    expect(query.params).toEqual([due]);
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
    startedAt: at.toISOString(),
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
        endedAt: at.toISOString(),
        submittedAt: at.toISOString(),
      }),
    ).toMatchObject({
      state: 'waiting',
      awaiting: 'ops',
      failureCode: 'marking_failed',
      endReason: 'time_limit',
    });
  });

  it('shows an unknown historical end without opening a cutoff or inventing a date', () => {
    expect(
      toAttemptProgress({
        ...fields,
        status: 'expired',
        dueAt: at.toISOString(),
        endReason: 'time_limit',
      }),
    ).toMatchObject({ state: 'no_result', endedAt: null });
    expect(toAttemptProgress({ ...fields, status: 'voided' })).toMatchObject({
      state: 'voided',
      endedAt: null,
    });
  });

  it('distinguishes legacy expired decisions from an end without a result', () => {
    expect(
      toAttemptProgress({
        ...fields,
        status: 'expired',
        passed: true,
        decidedAt: at.toISOString(),
        endReason: 'time_limit',
        endedAt: at.toISOString(),
      }),
    ).toMatchObject({ state: 'decided', score: null, decidedAt: at });
    expect(
      toAttemptProgress({
        ...fields,
        status: 'expired',
        endReason: 'consent_withdrawn',
        endedAt: at.toISOString(),
      }),
    ).toMatchObject({ state: 'no_result', endReason: 'access_ended', endedAt: at });
  });
});
