import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it } from 'vitest';
import {
  getRemainingAssessmentAttempts,
  nextAssessmentAttemptNumber,
  readAssessmentRetryAt,
  readLatestAssessmentVersionQuota,
  readSavedAssessmentAttempts,
} from './assessment-attempts.js';
import { grantAssessmentAttempt } from './assessment-attempt-grants.js';
import { createDb, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { assessmentAttemptGrants, assessmentAttempts, assessmentVersions } from './schema/index.js';
import { openTransaction, untilBlocked } from './testing/concurrency.js';
import { makeAssessment, makeUser, rejectionOf } from './testing/fixtures.js';

const db = createDb(inject('databaseUrl'));
afterAll(() => db.$client.end());
const accessible = () => Promise.resolve(null);

async function setup(maxAttempts: number) {
  const expert = await makeUser(db, 'expert');
  const ops = await makeUser(db, 'ops');
  const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts });
  const bucket = {
    expertId: expert.id,
    assessmentId: assessment.id,
    assessmentVersionId: version.id,
  };
  const start = (
    tx: Tx,
    attemptNumber: number,
    assessmentVersionId = version.id,
    status: 'expired' | 'in_progress' = 'expired',
  ) =>
    tx
      .insert(assessmentAttempts)
      .values({ ...bucket, assessmentVersionId, attemptNumber, status })
      .returning()
      .execute();
  const addVersion = async (
    number: number,
    maxAttempts: number | null,
    retakeCooldownHours?: number,
  ) => {
    const id = newId();
    await db.insert(assessmentVersions).values({
      id,
      assessmentId: assessment.id,
      version: number,
      content: {},
      passScore: 70,
      maxAttempts,
      retakeCooldownHours,
      publishedAt: new Date(),
      createdBy: ops.id,
    });
    return id;
  };
  const input = () => ({
    expertId: expert.id,
    assessmentId: assessment.id,
    actorId: ops.id,
    requestId: newId(),
    reason: 'Approved extra sitting',
    inputHash: 'a'.repeat(64),
  });
  const remaining = (assessmentVersionId = version.id) =>
    getRemainingAssessmentAttempts(db, expert.id, assessmentVersionId);
  return { expert, bucket, start, addVersion, input, remaining };
}

describe('grant-aware attempt quota', () => {
  it('grants exactly one after lowering a cap, uses it, and respects a higher cap and a void', async () => {
    const { start, addVersion, input, remaining } = await setup(3);
    await db.transaction(async (tx) => {
      for (const n of [1, 2, 3]) await start(tx, n);
    });
    const low = await addVersion(2, 1);
    expect(await remaining(low)).toBe(0);
    const request = input();
    const grant = await db.transaction((tx) => grantAssessmentAttempt(tx, request, accessible));
    expect(grant).toMatchObject({ status: 'granted', remaining: 1 });
    expect(await remaining(low)).toBe(1);
    const [last] = await db.transaction((tx) => start(tx, 4, low));
    expect(await remaining(low)).toBe(0);
    expect(
      await db.transaction((tx) => grantAssessmentAttempt(tx, request, accessible)),
    ).toMatchObject({
      status: 'granted',
      grantId: grant.status === 'granted' ? grant.grantId : null,
      remaining: 1,
    });
    const high = await addVersion(3, 5);
    expect(await remaining(high)).toBe(2);
    await db
      .update(assessmentAttempts)
      .set({ status: 'voided' })
      .where(eq(assessmentAttempts.id, last!.id));
    expect(await remaining(low)).toBe(1);
    expect(await remaining(high)).toBe(3);
    expect(await remaining(await addVersion(4, null))).toBeNull();
  });

  it.each(['grant/grant', 'grant/Start', 'Start/Start', 'void/Start'] as const)(
    'serializes %s under the expert lock',
    async (race) => {
      const { start, addVersion, input, remaining } = await setup(1);
      const version2 = await addVersion(2, 1);
      const first = await openTransaction(db);
      const second = await openTransaction(db);
      try {
        if (race === 'Start/Start') {
          await start(first.tx, 1, undefined, 'in_progress');
          const late = rejectionOf(start(second.tx, 2, version2, 'in_progress'));
          await untilBlocked(db, second.pid, first.pid);
          await first.commit();
          expect(await late).toMatchObject({ constraint: 'assessment_attempts_max_attempts' });
          await second.rollback();
          return;
        }
        const [used] = await db.transaction((tx) => start(tx, 1));
        if (race === 'void/Start') {
          await first.tx
            .update(assessmentAttempts)
            .set({ status: 'voided' })
            .where(eq(assessmentAttempts.id, used!.id));
        } else {
          expect(await grantAssessmentAttempt(first.tx, input(), accessible)).toMatchObject({
            status: 'granted',
          });
        }
        if (race === 'grant/grant') {
          const late = grantAssessmentAttempt(second.tx, input(), accessible);
          await untilBlocked(db, second.pid, first.pid);
          await first.commit();
          expect(await late).toEqual({ status: 'refused', reason: 'attempts_available' });
        } else {
          const late = start(second.tx, 2, version2, 'in_progress');
          await untilBlocked(db, second.pid, first.pid);
          await first.commit();
          expect(await late).toHaveLength(1);
        }
        await second.commit();
        expect(await remaining()).toBe(race === 'grant/grant' ? 1 : 0);
      } finally {
        await first.rollback();
        await second.rollback();
      }
    },
    25_000,
  );

  it('rolls back grant quota and redacts the private fields on erasure', async () => {
    const { expert, start, input, remaining } = await setup(1);
    await db.transaction((tx) => start(tx, 1));
    const request = input();
    const failure = new Error('rollback probe');
    await expect(
      db.transaction(async (tx) => {
        expect(await grantAssessmentAttempt(tx, request, accessible)).toMatchObject({
          status: 'granted',
        });
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await remaining()).toBe(0);
    await db.transaction((tx) => grantAssessmentAttempt(tx, request, accessible));
    await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
    await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
    expect(
      await db
        .select()
        .from(assessmentAttemptGrants)
        .where(eq(assessmentAttemptGrants.expertId, expert.id)),
    ).toMatchObject([{ quotaFloor: 2, reason: null, inputHash: null }]);
    expect(await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible))).toEqual({
      status: 'refused',
      reason: 'account_blocked',
    });
  });
});

it('keeps three immutable grants across versions and replays before target checks', async () => {
  const { start, input, bucket, remaining } = await setup(1);
  await db.transaction((tx) => start(tx, 1));
  const request = input();
  const first = await db.transaction((tx) => grantAssessmentAttempt(tx, request, accessible));
  const checkClosed = () => Promise.resolve('step_done' as const);
  expect(
    await db.transaction((tx) => grantAssessmentAttempt(tx, request, checkClosed)),
  ).toMatchObject({ status: 'granted', remaining: 1 });
  expect(
    await db.transaction((tx) =>
      grantAssessmentAttempt(tx, { ...request, inputHash: 'b'.repeat(64) }, accessible),
    ),
  ).toEqual({ status: 'refused', reason: 'request_id_reused' });
  const [used] = await db.transaction((tx) => start(tx, 2));
  expect(first).toMatchObject({ created: true });
  expect(used).toBeDefined();
  expect(await db.transaction((tx) => grantAssessmentAttempt(tx, input(), checkClosed))).toEqual({
    status: 'refused',
    reason: 'step_done',
  });
  for (const n of [3, 4]) {
    expect(
      await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible)),
    ).toMatchObject({ created: true });
    await db.transaction((tx) => start(tx, n));
  }
  expect(await remaining()).toBe(0);
  expect(await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible))).toEqual({
    status: 'refused',
    reason: 'grant_limit_reached',
  });
  expect(
    await rejectionOf(
      db
        .update(assessmentAttemptGrants)
        .set({ quotaFloor: 500 })
        .where(eq(assessmentAttemptGrants.expertId, bucket.expertId)),
    ),
  ).toMatchObject({ constraint: 'assessment_attempt_grants_append_only' });
});

it('reuses the Start-page count, preserves pinned cooldown and never reuses the number of a voided attempt', async () => {
  const { start, bucket, addVersion, input } = await setup(1);
  const pinned = await addVersion(2, 1, 2);
  const [row] = await db.transaction((tx) => start(tx, 1, pinned));
  expect(row!.endedAt).toBeInstanceOf(Date);
  const [saved] = await readSavedAssessmentAttempts(db, bucket.expertId, [row!.id]);
  expect(saved).toMatchObject({ endedAt: row!.endedAt, awaiting: null, endReason: 'time_limit' });
  const retryAt = new Date(row!.endedAt!.getTime() + 2 * 3_600_000);
  await addVersion(3, 1, 0);
  expect(
    await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible)),
  ).toMatchObject({ status: 'granted' });
  expect(
    await readLatestAssessmentVersionQuota(db, bucket.expertId, bucket.assessmentId),
  ).toMatchObject({ remaining: 1 });
  expect(
    await db.transaction((tx) => readAssessmentRetryAt(tx, bucket.expertId, bucket.assessmentId)),
  ).toEqual(retryAt);
  await db
    .update(assessmentAttempts)
    .set({ status: 'voided' })
    .where(eq(assessmentAttempts.id, row!.id));
  expect(
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM public.users WHERE id = ${bucket.expertId} FOR NO KEY UPDATE`,
      );
      return nextAssessmentAttemptNumber(tx, bucket.expertId, bucket.assessmentId);
    }),
  ).toBe(2);
});

it.each(['grant', 'void'] as const)(
  'serializes Start first and %s second at exhaustion',
  async (other) => {
    const { expert, start, input, remaining } = await setup(1);
    const [used] = await db.transaction((tx) => start(tx, 1));
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    try {
      await first.tx.execute(
        sql`SELECT 1 FROM public.users WHERE id = ${expert.id} FOR NO KEY UPDATE`,
      );
      expect(
        await rejectionOf(first.tx.transaction((tx) => start(tx, 2, undefined, 'in_progress'))),
      ).toMatchObject({
        constraint: 'assessment_attempts_max_attempts',
      });
      const later =
        other === 'grant'
          ? grantAssessmentAttempt(second.tx, input(), accessible)
          : second.tx
              .update(assessmentAttempts)
              .set({ status: 'voided' })
              .where(eq(assessmentAttempts.id, used!.id))
              .execute();
      await untilBlocked(db, second.pid, first.pid);
      await first.commit();
      await later;
      await second.commit();
      expect(await remaining()).toBe(1);
    } finally {
      await first.rollback();
      await second.rollback();
    }
  },
);
it('denies an exhausted quota with saved waiting work and reports the exact current-pass refusal', async () => {
  const { bucket, input } = await setup(1);
  await db.insert(assessmentAttempts).values({
    ...bucket,
    attemptNumber: 1,
    status: 'submitted',
    submittedAt: new Date(),
    awaiting: 'ops',
    endReason: 'time_limit',
    failureCode: 'marking_failed',
  });
  expect(await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible))).toEqual({
    status: 'refused',
    reason: 'attempt_open',
  });
  expect(
    await db.transaction((tx) =>
      grantAssessmentAttempt(tx, input(), () => Promise.resolve('already_passed')),
    ),
  ).toEqual({ status: 'refused', reason: 'already_passed' });
});

it.each(['grant', 'erasure'] as const)(
  'orders erasure and grant with %s first',
  async (winner) => {
    const { expert, start, input } = await setup(1);
    await db.transaction((tx) => start(tx, 1));
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    const erase = (tx: Tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null });
    const grant = (tx: Tx) => grantAssessmentAttempt(tx, input(), accessible);
    try {
      if (winner === 'grant') {
        expect(await grant(first.tx)).toMatchObject({ status: 'granted' });
        const late = erase(second.tx);
        await untilBlocked(db, second.pid, first.pid);
        await first.commit();
        await late;
      } else {
        await erase(first.tx);
        const late = grant(second.tx);
        await untilBlocked(db, second.pid, first.pid);
        await first.commit();
        expect(await late).toEqual({ status: 'refused', reason: 'account_blocked' });
      }
      await second.commit();
      const saved = await db
        .select()
        .from(assessmentAttemptGrants)
        .where(eq(assessmentAttemptGrants.expertId, expert.id));
      if (winner === 'grant') expect(saved).toMatchObject([{ reason: null, inputHash: null }]);
      else expect(saved).toEqual([]);
    } finally {
      await first.rollback();
      await second.rollback();
    }
  },
  25_000,
);
