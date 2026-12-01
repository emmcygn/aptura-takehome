import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it, vi } from 'vitest';
import {
  getRemainingAssessmentAttempts,
  nextAssessmentAttemptNumber,
  readAssessmentRetryAt,
  readLatestAssessmentVersionQuota,
  readSavedAssessmentAttempts,
  voidAssessmentAttempt,
} from './assessment-attempts.js';
import { grantAssessmentAttempt } from './assessment-attempt-grants.js';
import { createDb, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { assessmentAttemptGrants, assessmentAttempts, assessmentVersions } from './schema/index.js';
import { openTransaction } from './testing/concurrency.js';
import { makeAssessment, makeUser, rejectionOf } from './testing/fixtures.js';

const db = createDb(inject('databaseUrl'));
afterAll(() => db.$client.end());
const accessible = () => Promise.resolve(null);

const strongUserLock = /select .* from "users" .* for update$/i;
const countingUserLock = /select .* from "users" .* for no key update$/i;
const insertAttempt = /^insert into "assessment_attempts"/i;
const attemptLock = /select .* from "assessment_attempts" .* for no key update$/i;

async function race<A, B>(
  first: (tx: Tx) => Promise<A>,
  second: (tx: Tx) => Promise<B>,
  waitsOn: RegExp,
  pauseAfter?: { query: RegExp; expertId: string },
): Promise<[A, B]> {
  const holder = await openTransaction(db);
  const waiter = await openTransaction(db);
  const session = holder.tx._.session;
  const prepare = session.prepareQuery.bind(session);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let held = false;
  let firstFinished = false;
  let secondFinished = false;
  let firstWork: Promise<A> | undefined;
  let secondWork: Promise<B> | undefined;
  const spy = vi.spyOn(session, 'prepareQuery').mockImplementation((...args) => {
    const query = prepare(...args);
    const { sql: statement, params } = query.getQuery();
    if (pauseAfter?.query.test(statement) && params.includes(pauseAfter.expertId)) {
      const execute = query.execute.bind(query);
      vi.spyOn(query, 'execute').mockImplementation(async (...args) => {
        const result = await execute(...args);
        if (!held) {
          held = true;
          await gate;
        }
        return result;
      });
    }
    return query;
  });
  try {
    firstWork = first(holder.tx).finally(() => {
      firstFinished = true;
    });
    void firstWork.catch(() => {});
    if (pauseAfter === undefined) {
      await firstWork;
    } else {
      await vi.waitFor(
        () => {
          expect(firstFinished, 'First operation finished without taking its prelock').toBe(false);
          expect(held, `First operation did not acquire ${pauseAfter.query}`).toBe(true);
        },
        { timeout: 4_000 },
      );
    }
    secondWork = second(waiter.tx).finally(() => {
      secondFinished = true;
    });
    void secondWork.catch(() => {});
    await vi.waitFor(
      async () => {
        expect(secondFinished, 'Second operation finished without waiting for the lock').toBe(
          false,
        );
        const [activity] = await db.execute<{
          query: string;
          wait_event_type: string;
          blockers: number[];
        }>(sql`
        SELECT query, wait_event_type, pg_blocking_pids(pid) AS blockers
        FROM pg_stat_activity WHERE pid = ${waiter.pid}
      `);
        expect(activity?.blockers).toContain(holder.pid);
        expect(activity?.wait_event_type).toBe('Lock');
        expect(activity?.query).toMatch(waitsOn);
      },
      { timeout: 4_000 },
    );
    releaseGate();
    const firstResult = await firstWork;
    await holder.commit();
    const secondResult = await secondWork;
    await waiter.commit();
    return [firstResult, secondResult];
  } finally {
    releaseGate();
    spy.mockRestore();
    await Promise.allSettled([firstWork]);
    await holder.rollback();
    await Promise.allSettled([secondWork]);
    await waiter.rollback();
  }
}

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
    expect(await db.transaction((tx) => voidAssessmentAttempt(tx, last!.id))).toBe('voided');
    expect(await remaining(low)).toBe(1);
    expect(await remaining(high)).toBe(3);
    expect(await remaining(await addVersion(4, null))).toBeNull();
  });

  it('serializes two closed Start writes at the quota lock across versions', async () => {
    const { start, addVersion, remaining } = await setup(1);
    const version2 = await addVersion(2, 1);
    // Distinct numbers and closed rows avoid waiting on either unique index.
    const [accepted, refused] = await race(
      (tx) => start(tx, 1),
      (tx) =>
        rejectionOf(tx.transaction((savepoint) => start(savepoint, 2, version2, 'in_progress'))),
      insertAttempt,
    );
    expect(accepted).toHaveLength(1);
    expect(refused).toMatchObject({ constraint: 'assessment_attempts_max_attempts' });
    expect(await remaining(version2)).toBe(0);
  });

  it('waits on the expert row when a Start insert has no competing attempt write', async () => {
    const { expert, start } = await setup(1);
    const [, started] = await race(
      async (tx) => {
        await tx.execute(
          sql`SELECT id FROM public.users WHERE id = ${expert.id} FOR NO KEY UPDATE`,
        );
      },
      (tx) => start(tx, 1, undefined, 'in_progress'),
      insertAttempt,
    );
    expect(started).toHaveLength(1);
  });

  it('serializes two grants at the expert prelock before either grant writes', async () => {
    const { expert, start, input, remaining } = await setup(1);
    await db.transaction((tx) => start(tx, 1));
    const grant = (tx: Tx) => grantAssessmentAttempt(tx, input(), accessible);
    const [accepted, refused] = await race(grant, grant, countingUserLock, {
      query: countingUserLock,
      expertId: expert.id,
    });
    expect(accepted).toMatchObject({ status: 'granted' });
    expect(refused).toEqual({ status: 'refused', reason: 'attempts_available' });
    expect(await remaining()).toBe(1);
  });

  it('waits on the grant expert lock before Start counts the newly available try', async () => {
    const { expert, start, input, remaining } = await setup(1);
    await db.transaction((tx) => start(tx, 1));
    const [grant, started] = await race(
      (tx) => grantAssessmentAttempt(tx, input(), accessible),
      (tx) => start(tx, 2, undefined, 'in_progress'),
      insertAttempt,
      { query: countingUserLock, expertId: expert.id },
    );
    expect(grant).toMatchObject({ status: 'granted' });
    expect(started).toHaveLength(1);
    expect(await remaining()).toBe(0);
  });

  it('waits on Start before granting after it consumes the last try', async () => {
    const { start, input, remaining } = await setup(1);
    const [started, grant] = await race(
      (tx) => start(tx, 1),
      (tx) => grantAssessmentAttempt(tx, input(), accessible),
      countingUserLock,
    );
    expect(started).toHaveLength(1);
    expect(grant).toMatchObject({ status: 'granted' });
    expect(await remaining()).toBe(1);
  });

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

  it('checks the grant creation timestamp and preserves it during erasure', async () => {
    const { expert, start, input } = await setup(1);
    await db.transaction((tx) => start(tx, 1));
    const request = input();
    const id = newId();
    const insert = (date: string) =>
      db.insert(assessmentAttemptGrants).values({
        ...request,
        id,
        quotaFloor: 2,
        createdAt: sql`${date}::timestamptz`,
      });
    for (const date of [
      'infinity',
      '-infinity',
      '0001-12-31 23:59:59+00 BC',
      '10000-01-01 00:00:00+00',
    ]) {
      expect(await rejectionOf(insert(date).execute())).toEqual({
        code: '23514',
        constraint: 'assessment_attempt_grants_created_at_range',
      });
    }
    const first = '0001-01-01T00:00:00.000Z';
    await insert(first);
    await db.transaction((tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null }));
    const [grant] = await db
      .select({
        sameCreatedAt: sql<boolean>`${assessmentAttemptGrants.createdAt} = ${first}::timestamptz`,
        reason: assessmentAttemptGrants.reason,
        inputHash: assessmentAttemptGrants.inputHash,
      })
      .from(assessmentAttemptGrants)
      .where(eq(assessmentAttemptGrants.id, id));
    expect(grant).toEqual({ sameCreatedAt: true, reason: null, inputHash: null });
  });
});

it('keeps three immutable grants across versions and replays before target checks', async () => {
  const { start, input, addVersion, bucket, remaining } = await setup(1);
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
  const latest = await addVersion(2, 1);
  for (const n of [3, 4]) {
    expect(
      await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible)),
    ).toMatchObject({ created: true });
    await db.transaction((tx) => start(tx, n, latest));
  }
  expect(await remaining(latest)).toBe(0);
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
  expect(saved).toMatchObject({ awaiting: null, endReason: 'time_limit' });
  expect(new Date(saved!.endedAt!)).toEqual(row!.endedAt);
  const retryAt = new Date(row!.endedAt!.getTime() + 2 * 3_600_000);
  await addVersion(3, 1, 0);
  expect(
    await db.transaction((tx) => grantAssessmentAttempt(tx, input(), accessible)),
  ).toMatchObject({ status: 'granted' });
  expect(
    await readLatestAssessmentVersionQuota(db, bucket.expertId, bucket.assessmentId),
  ).toMatchObject({ remaining: 1 });
  const exactRetryAt = await db.transaction((tx) =>
    readAssessmentRetryAt(tx, bucket.expertId, bucket.assessmentId),
  );
  expect(new Date(exactRetryAt!)).toEqual(retryAt);
  expect(exactRetryAt?.slice(-8)).toBe(saved!.endedAt?.slice(-8));
  expect(await db.transaction((tx) => voidAssessmentAttempt(tx, row!.id))).toBe('voided');
  expect(
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM public.users WHERE id = ${bucket.expertId} FOR NO KEY UPDATE`,
      );
      return nextAssessmentAttemptNumber(tx, bucket.expertId, bucket.assessmentId);
    }),
  ).toBe(2);
});

it.each(['void', 'Start'] as const)(
  'serializes void and Start with %s first',
  async (winner) => {
    const { expert, start, remaining } = await setup(winner === 'void' ? 1 : 2);
    const [used] = await db.transaction((tx) => start(tx, 1));
    const voidAttempt = (tx: Tx) => voidAssessmentAttempt(tx, used!.id);
    const startAttempt = (tx: Tx) => start(tx, 2);
    const [voided, started] =
      winner === 'void'
        ? await race(voidAttempt, startAttempt, insertAttempt, {
            query: strongUserLock,
            expertId: expert.id,
          })
        : await race(startAttempt, voidAttempt, strongUserLock).then(
            ([rows, result]) => [result, rows] as const,
          );
    expect(voided).toBe('voided');
    expect(started).toHaveLength(1);
    expect(await remaining()).toBe(winner === 'void' ? 0 : 1);
    expect(await db.transaction(voidAttempt)).toBe('already_voided');
  },
  25_000,
);

it.each(['void', 'grant'] as const)(
  'serializes void and grant with %s first',
  async (winner) => {
    const { expert, start, input, remaining } = await setup(1);
    const [used] = await db.transaction((tx) => start(tx, 1));
    const voidAttempt = (tx: Tx) => voidAssessmentAttempt(tx, used!.id);
    const grant = (tx: Tx) => grantAssessmentAttempt(tx, input(), accessible);
    if (winner === 'void') {
      const [voided, refusal] = await race(voidAttempt, grant, countingUserLock, {
        query: strongUserLock,
        expertId: expert.id,
      });
      expect(voided).toBe('voided');
      expect(refusal).toEqual({ status: 'refused', reason: 'attempts_available' });
      expect(await remaining()).toBe(1);
    } else {
      const [granted, voided] = await race(grant, voidAttempt, strongUserLock, {
        query: countingUserLock,
        expertId: expert.id,
      });
      expect(granted).toMatchObject({ status: 'granted' });
      expect(voided).toBe('voided');
      expect(await remaining()).toBe(2);
    }
  },
  25_000,
);

it('rechecks the attempt under its row lock before issuing the void', async () => {
  const { start } = await setup(1);
  const [used] = await db.transaction((tx) => start(tx, 1));
  const [, result] = await race(
    async (tx) => {
      await tx
        .select({ id: assessmentAttempts.id })
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.id, used!.id))
        .for('no key update');
    },
    (tx) => voidAssessmentAttempt(tx, used!.id),
    attemptLock,
  );
  expect(result).toBe('voided');
});

it.each(['void', 'erasure'] as const)(
  'serializes void and erasure with %s first',
  async (winner) => {
    const { expert, start } = await setup(1);
    const [used] = await db.transaction((tx) => start(tx, 1));
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM public.users WHERE id = ${expert.id} FOR UPDATE`);
      await tx
        .update(assessmentAttempts)
        .set({ responses: { answer: 1 } })
        .where(eq(assessmentAttempts.id, used!.id));
    });
    const voidAttempt = (tx: Tx) => voidAssessmentAttempt(tx, used!.id);
    const erase = (tx: Tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null });
    const pauseAfter = { query: strongUserLock, expertId: expert.id };
    if (winner === 'void') {
      const [result] = await race(voidAttempt, erase, strongUserLock, pauseAfter);
      expect(result).toBe('voided');
    } else {
      const [, result] = await race(erase, voidAttempt, strongUserLock, pauseAfter);
      expect(result).toBe('erased');
      const rawVoid = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM public.users WHERE id = ${expert.id} FOR UPDATE`);
        await tx.execute(
          sql`UPDATE public.assessment_attempts SET status = 'voided' WHERE id = ${used!.id}`,
        );
      });
      expect(await rejectionOf(rawVoid)).toMatchObject({
        constraint: 'expert_personal_data_erased',
      });
    }
    expect(
      await db
        .select({ status: assessmentAttempts.status, responses: assessmentAttempts.responses })
        .from(assessmentAttempts)
        .where(eq(assessmentAttempts.id, used!.id)),
    ).toEqual([{ status: winner === 'void' ? 'voided' : 'expired', responses: {} }]);
  },
  25_000,
);

it('denies a grant while saved work is waiting for a grade', async () => {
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
});

it('propagates the caller’s current-pass refusal', async () => {
  const { start, input } = await setup(1);
  await db.transaction((tx) => start(tx, 1));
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
    const erase = (tx: Tx) => eraseExpertPersonalData(tx, expert.id, { actorUserId: null });
    const grant = (tx: Tx) => grantAssessmentAttempt(tx, input(), accessible);
    if (winner === 'grant') {
      const [accepted] = await race(grant, erase, strongUserLock, {
        query: countingUserLock,
        expertId: expert.id,
      });
      expect(accepted).toMatchObject({ status: 'granted' });
    } else {
      const [, refused] = await race(erase, grant, countingUserLock, {
        query: strongUserLock,
        expertId: expert.id,
      });
      expect(refused).toEqual({ status: 'refused', reason: 'account_blocked' });
    }
    const saved = await db
      .select()
      .from(assessmentAttemptGrants)
      .where(eq(assessmentAttemptGrants.expertId, expert.id));
    if (winner === 'grant') expect(saved).toMatchObject([{ reason: null, inputHash: null }]);
    else expect(saved).toEqual([]);
  },
  25_000,
);
