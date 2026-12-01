import { and, eq, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { lockExpertsForPersonalData } from './expert-lock.js';
import { newId } from './ids.js';
import {
  assessmentAttempts,
  assessmentVersions,
  events,
  notifications,
  users,
} from './schema/index.js';
import { openTransaction, settledOrBlocked, untilBlocked } from './testing/concurrency.js';
import {
  SQLSTATE,
  makeAssessment,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
  type Rejection,
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * Findings 1 to 3 of the second review: the attempt limit and the published
 * version rule on every write path, at every isolation level, under races.
 * Every race is stepped: a statement only starts once Postgres reports the
 * previous one as finished or blocked.
 */

const OVER_LIMIT: Rejection = {
  code: SQLSTATE.checkViolation,
  constraint: 'assessment_attempts_max_attempts',
};
const WRONG_ISOLATION: Rejection = {
  code: SQLSTATE.invalidTransactionState,
  constraint: 'assessment_attempts_read_committed',
};
const NOT_PUBLISHED: Rejection = {
  code: SQLSTATE.checkViolation,
  constraint: 'assessment_attempts_published_version',
};

/** Holds the transactions under test. */
let db: Db;
/** Never inside a transaction: sets up rows and watches for blocked backends. */
let observer: Db;

// A database of its own: these tests hold locks, and other files TRUNCATE.
let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 6 });
  observer = createDb(database.url, { max: 2 });
});

afterAll(async () => {
  await db.$client.end();
  await observer.$client.end();
  await database.drop();
});

async function setUp(maxAttempts: number | null) {
  const ops = await makeUser(observer, 'ops');
  const expert = await makeUser(observer, 'expert');
  const { assessment, version } = await makeAssessment(observer, ops.id, { maxAttempts });
  return {
    opsId: ops.id,
    bucket: {
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
    },
  };
}

type Bucket = Awaited<ReturnType<typeof setUp>>['bucket'];

async function addAttempt(
  bucket: Bucket,
  attemptNumber: number,
  status: 'expired' | 'voided',
): Promise<string> {
  const id = newId();
  await observer.insert(assessmentAttempts).values({ ...bucket, id, attemptNumber, status });
  return id;
}

async function addVersion(
  bucket: Bucket,
  opsId: string,
  version: number,
  maxAttempts: number | null,
): Promise<string> {
  const id = newId();
  await observer.insert(assessmentVersions).values({
    id,
    assessmentId: bucket.assessmentId,
    version,
    content: {},
    passScore: 70,
    maxAttempts,
    publishedAt: new Date(),
    createdBy: opsId,
  });
  return id;
}

async function countedAttempts(bucket: Bucket): Promise<number> {
  return observer.$count(
    assessmentAttempts,
    and(
      eq(assessmentAttempts.expertId, bucket.expertId),
      eq(assessmentAttempts.assessmentId, bucket.assessmentId),
      ne(assessmentAttempts.status, 'voided'),
    ),
  );
}

describe('the limit covers updates, not only inserts', () => {
  it('refuses to un-void an attempt when the limit is already used up', async () => {
    const { bucket } = await setUp(1);
    await addAttempt(bucket, 1, 'expired');
    const voided = await addAttempt(bucket, 2, 'voided');

    const rejection = await rejectionOf(
      observer
        .update(assessmentAttempts)
        .set({ status: 'expired' })
        .where(eq(assessmentAttempts.id, voided)),
    );

    expect(rejection).toEqual(OVER_LIMIT);
    expect(await countedAttempts(bucket)).toBe(1);
  });

  it('refuses a bulk un-void that would pass the limit part-way through', async () => {
    const { bucket } = await setUp(2);
    for (const number of [1, 2, 3]) await addAttempt(bucket, number, 'voided');

    // The history guard blocks the first row before this statement can use
    // up its quota. Suspend only that guard in a transaction that rolls back,
    // so the original bulk quota check can reach the third row.
    expect(
      await rejectionOf(
        observer.transaction(async (tx) => {
          await tx.execute(sql`
            ALTER TABLE public.assessment_attempts DISABLE TRIGGER assessment_attempts_keep_history
          `);
          await tx
            .update(assessmentAttempts)
            .set({ status: 'expired', endReason: 'time_limit' })
            .where(eq(assessmentAttempts.expertId, bucket.expertId));
          tx.rollback();
        }),
      ),
    ).toEqual(OVER_LIMIT);

    expect(
      await rejectionOf(
        observer
          .update(assessmentAttempts)
          .set({ status: 'expired' })
          .where(eq(assessmentAttempts.expertId, bucket.expertId)),
      ),
    ).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'assessment_attempts_decision',
    });
    expect(await countedAttempts(bucket)).toBe(0);
  });

  it('refuses to move a counted attempt to an expert whose limit is used up', async () => {
    const { bucket } = await setUp(1);
    const full = { ...bucket, expertId: (await makeUser(observer, 'expert')).id };
    const moving = await addAttempt(bucket, 1, 'expired');
    await addAttempt(full, 2, 'expired');

    const rejection = await rejectionOf(
      observer
        .update(assessmentAttempts)
        .set({ expertId: full.expertId })
        .where(eq(assessmentAttempts.id, moving)),
    );

    expect(rejection).toEqual(OVER_LIMIT);
  });

  it('refuses to move a counted attempt to an assessment whose limit is used up', async () => {
    const { bucket } = await setUp(1);
    const other = await setUp(1);
    const full = { ...other.bucket, expertId: bucket.expertId };
    const moving = await addAttempt(bucket, 1, 'expired');
    await addAttempt(full, 2, 'expired');

    const rejection = await rejectionOf(
      observer
        .update(assessmentAttempts)
        .set({
          assessmentId: full.assessmentId,
          assessmentVersionId: full.assessmentVersionId,
        })
        .where(eq(assessmentAttempts.id, moving)),
    );

    expect(rejection).toEqual(OVER_LIMIT);
  });

  it('refuses to move a counted attempt to a version with a lower limit', async () => {
    const { bucket, opsId } = await setUp(2);
    const stricter = await addVersion(bucket, opsId, 2, 1);
    await addAttempt(bucket, 1, 'expired');
    const moving = await addAttempt(bucket, 2, 'expired');

    const rejection = await rejectionOf(
      observer
        .update(assessmentAttempts)
        .set({ assessmentVersionId: stricter })
        .where(eq(assessmentAttempts.id, moving)),
    );

    expect(rejection).toEqual(OVER_LIMIT);
  });

  it('excludes the row being changed before rejecting an immutable version change', async () => {
    const { bucket, opsId } = await setUp(1);
    const sameLimit = await addVersion(bucket, opsId, 2, 1);
    const id = await addAttempt(bucket, 1, 'expired');
    const where = eq(assessmentAttempts.id, id);

    expect(
      await rejectionOf(
        observer.update(assessmentAttempts).set({ assessmentVersionId: sameLimit }).where(where),
      ),
    ).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'assessment_attempts_identity',
    });
    await observer.update(assessmentAttempts).set({ autoScore: 10 }).where(where);
    expect(await countedAttempts(bucket)).toBe(1);
  });

  it('never revives a void even with available quota', async () => {
    const { bucket } = await setUp(1);
    const id = await addAttempt(bucket, 1, 'voided');
    expect(
      await rejectionOf(
        observer
          .update(assessmentAttempts)
          .set({ status: 'expired' })
          .where(eq(assessmentAttempts.id, id)),
      ),
    ).toEqual({
      code: SQLSTATE.restrictViolation,
      constraint: 'assessment_attempts_decision',
    });
    expect(await countedAttempts(bucket)).toBe(0);
  });
});

describe('the limit holds at every isolation level', () => {
  for (const isolationLevel of ['repeatable read', 'serializable'] as const) {
    it(`cannot be passed by two ${isolationLevel} transactions with old snapshots`, async () => {
      const { bucket } = await setUp(1);
      const first = await openTransaction(db, { isolationLevel });
      const second = await openTransaction(db, { isolationLevel });
      try {
        // Both snapshots exist before either insert.
        const insert = (tx: typeof first.tx, attemptNumber: number) =>
          tx
            .insert(assessmentAttempts)
            .values({ ...bucket, attemptNumber, status: 'expired' })
            .execute();

        expect(await rejectionOf(insert(first.tx, 1))).toEqual(WRONG_ISOLATION);
        await first.rollback();
        expect(await rejectionOf(insert(second.tx, 2))).toEqual(WRONG_ISOLATION);
        await second.rollback();
        expect(await countedAttempts(bucket)).toBe(0);
      } finally {
        await first.rollback();
        await second.rollback();
      }
    });
  }

  it('refuses a counting update outside read committed, and allows one that does not count', async () => {
    const { bucket } = await setUp(1);
    const id = await addAttempt(bucket, 1, 'voided');
    const where = eq(assessmentAttempts.id, id);
    const config = { isolationLevel: 'repeatable read' } as const;

    const counting = await rejectionOf(
      db.transaction(
        (tx) => tx.update(assessmentAttempts).set({ status: 'expired' }).where(where),
        config,
      ),
    );
    await db.transaction(
      (tx) => tx.update(assessmentAttempts).set({ autoScore: 10 }).where(where),
      config,
    );

    expect(counting).toEqual(WRONG_ISOLATION);
  });

  it('cannot be passed while the expert itself is still being created', async () => {
    // No row to lock yet: two attempts could both count zero, then both pass
    // the foreign key once the expert is committed.
    const { bucket } = await setUp(1);
    const pending = { ...bucket, expertId: newId() };
    const ids = [newId(), newId()] as const;
    const creator = await openTransaction(db);
    const gate = await openTransaction(db);
    const writers = [await openTransaction(db), await openTransaction(db)] as const;
    try {
      await creator.tx.insert(users).values({
        id: pending.expertId,
        role: 'expert',
        email: `${pending.expertId}@example.test`,
        passwordHash: 'x',
        fullName: 'Pending Person',
      });
      // Same primary keys as the writers' rows: a writer that gets past the
      // trigger waits here, before its foreign keys are checked.
      await gate.tx.insert(assessmentAttempts).values([
        { ...bucket, id: ids[0], attemptNumber: 1, status: 'expired' },
        { ...bucket, id: ids[1], attemptNumber: 2, status: 'voided' },
      ]);
      const run = async (index: 0 | 1): Promise<Rejection | 'committed'> => {
        try {
          await writers[index].tx.insert(assessmentAttempts).values({
            ...pending,
            id: ids[index],
            attemptNumber: index + 1,
            status: 'expired',
          });
          await writers[index].commit();
          return 'committed';
        } catch (error) {
          return rejectionOf(Promise.reject(error));
        }
      };
      const runs = [run(0), run(1)] as const;
      await settledOrBlocked(runs[0], observer, writers[0].pid, gate.pid);
      await settledOrBlocked(runs[1], observer, writers[1].pid, gate.pid);
      await creator.commit();
      await gate.rollback();

      const missingExpert = {
        code: SQLSTATE.foreignKeyViolation,
        constraint: 'assessment_attempts_expert_id_expert_profiles_user_id_fk',
      };
      expect(await Promise.all(runs)).toEqual([missingExpert, missingExpert]);
      expect(await countedAttempts(pending)).toBe(0);
    } finally {
      await creator.rollback();
      await gate.rollback();
      await writers[0].rollback();
      await writers[1].rollback();
    }
  });
});

describe('lock order', () => {
  it('reproduces the event / account lock upgrade deadlock', async () => {
    const { bucket } = await setUp(2);
    const eventId = newId();
    const eventWriter = await openTransaction(db);
    const accountWriter = await openTransaction(db);
    const outcomes: Promise<Rejection | 'committed'>[] = [];
    const finish = async (transaction: typeof eventWriter, statement: Promise<unknown>) => {
      try {
        await statement;
        await transaction.commit();
        return 'committed' as const;
      } catch (error) {
        await transaction.rollback();
        return rejectionOf(Promise.reject(error));
      }
    };
    try {
      await eventWriter.tx.insert(events).values({ ...eventBy(bucket.expertId), id: eventId });
      await accountWriter.tx.execute(
        sql`SELECT 1 FROM users WHERE id = ${bucket.expertId} FOR NO KEY UPDATE`,
      );
      const changeEmail = accountWriter.tx
        .update(users)
        .set({ email: `changed-${bucket.expertId}@example.test` })
        .where(eq(users.id, bucket.expertId))
        .execute();
      outcomes.push(finish(accountWriter, changeEmail));
      outcomes[0]?.catch(() => {});
      await untilBlocked(observer, accountWriter.pid, eventWriter.pid);
      outcomes.push(
        finish(
          eventWriter,
          eventWriter.tx
            .insert(assessmentAttempts)
            .values({
              ...bucket,
              attemptNumber: 1,
              status: 'expired',
            })
            .execute(),
        ),
      );
      const results = await Promise.all(outcomes);
      expect(results).toContain('committed');
      expect(results).toContainEqual({ code: '40P01', constraint: null });
      const eventCount = await observer.$count(events, eq(events.id, eventId));
      expect(eventCount).toBe(results[1] === 'committed' ? 1 : 0);
      expect(
        await observer.$count(assessmentAttempts, eq(assessmentAttempts.expertId, bucket.expertId)),
      ).toBe(eventCount);
    } finally {
      await eventWriter.rollback();
      await accountWriter.rollback();
      await Promise.allSettled(outcomes);
    }
  }, 25_000);

  it('prelocks users at full strength before writing an attempt, event and notification', async () => {
    const { bucket, opsId } = await setUp(2);
    const recipient = await makeUser(observer, 'expert');
    const writer = await openTransaction(db);
    const competing = await openTransaction(db);
    const eventId = newId();
    try {
      await lockExpertsForPersonalData(writer.tx, [recipient.id, bucket.expertId], [opsId]);
      // A foreign-key check must wait now, before it can hold a lock that
      // conflicts with this transaction changing the expert's email.
      const addEvent = competing.tx.insert(events).values(eventBy(bucket.expertId)).execute();
      const eventOutcome = rejectionOrSuccess(addEvent);
      const beforeEmail = await settledOrBlocked(eventOutcome, observer, competing.pid, writer.pid);
      const changedEmail = `changed-${bucket.expertId}@example.test`;
      const changeEmail = writer.tx
        .update(users)
        .set({ email: changedEmail })
        .where(eq(users.id, bucket.expertId))
        .execute();
      const emailOutcome = rejectionOrSuccess(changeEmail);
      if (beforeEmail === 'settled' && (await eventOutcome) === 'succeeded') {
        // A weaker helper lets the FK in first. The contender now blocks the
        // account change, even though the writer prelocked the account.
        const upgrade = await settledOrBlocked(emailOutcome, observer, writer.pid, competing.pid);
        if (upgrade === 'blocked') {
          const otherAttempt = rejectionOrSuccess(
            competing.tx
              .insert(assessmentAttempts)
              .values({
                ...bucket,
                attemptNumber: 2,
                status: 'expired',
              })
              .execute(),
          ).then(async (outcome) => {
            if (outcome === 'succeeded') await competing.commit();
            else await competing.rollback();
            return outcome;
          });
          const outcomes = await Promise.all([emailOutcome, otherAttempt]);
          expect(outcomes).toEqual(['succeeded', 'succeeded']);
        }
        await competing.commit();
      }
      expect(await emailOutcome).toBe('succeeded');
      await writer.tx.insert(assessmentAttempts).values({
        ...bucket,
        attemptNumber: 1,
        status: 'expired',
      });
      await writer.tx.insert(events).values({
        ...eventBy(bucket.expertId),
        id: eventId,
        actorRole: 'ops',
        actorUserId: opsId,
      });
      await writer.tx.insert(notifications).values({
        eventId,
        recipientUserId: recipient.id,
        type: 'attempt.started',
        channel: 'in_app',
        title: 'Attempt started',
      });
      await writer.commit();
      expect(await eventOutcome).toBe('succeeded');
      await competing.commit();
      const [account] = await observer
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, bucket.expertId));
      expect(account?.email).toBe(changedEmail);
      expect(
        await observer.$count(assessmentAttempts, eq(assessmentAttempts.expertId, bucket.expertId)),
      ).toBe(1);
      expect(await observer.$count(events, eq(events.id, eventId))).toBe(1);
      expect(await observer.$count(notifications, eq(notifications.eventId, eventId))).toBe(1);
    } finally {
      await writer.rollback();
      await competing.rollback();
    }
  }, 25_000);

  /**
   * Two single-statement bulk inserts, each stopped half-way by a locked
   * expert ("gate") that the test releases once both are stopped.
   */
  async function raceBulkInserts(sorted: boolean) {
    const { bucket } = await setUp(5);
    const ids = (await Promise.all(Array.from({ length: 4 }, () => makeUser(observer, 'expert'))))
      .map(({ id }) => id)
      .sort();
    const [low, firstGate, secondGate, high] = ids as [string, string, string, string];
    const gates = [firstGate, secondGate];

    const gate = await openTransaction(db);
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    const bulkInsert = async (
      transaction: typeof first,
      order: string[],
      gateId: string,
      attemptNumber: number,
    ): Promise<Rejection | 'committed'> => {
      const [before, after] = order;
      try {
        await transaction.tx.execute(sql`
          INSERT INTO assessment_attempts
            (id, expert_id, assessment_id, assessment_version_id, attempt_number, status)
          SELECT source.id, source.expert_id, ${bucket.assessmentId}::uuid,
                 ${bucket.assessmentVersionId}::uuid, ${attemptNumber}, 'expired'
          FROM (VALUES
            (1, ${newId()}::uuid, ${before}::uuid),
            (2, ${newId()}::uuid, ${gateId}::uuid),
            (3, ${newId()}::uuid, ${after}::uuid)
          ) AS source(position, id, expert_id)
          ORDER BY ${sorted ? sql`source.expert_id` : sql`source.position`}
        `);
        await transaction.commit();
        return 'committed';
      } catch (error) {
        await transaction.rollback();
        return rejectionOf(Promise.reject(error));
      }
    };
    try {
      for (const id of gates) {
        await gate.tx.execute(sql`SELECT 1 FROM users WHERE id = ${id} FOR NO KEY UPDATE`);
      }
      const firstRun = bulkInsert(first, [low, high], firstGate, 1);
      await untilBlocked(observer, first.pid, gate.pid);
      const secondRun = bulkInsert(second, [high, low], secondGate, 2);
      // Opposite orders: second stops at its gate. Same order: it already
      // waits for first. Either way it is blocked before the gates open.
      await untilBlocked(observer, second.pid, sorted ? first.pid : gate.pid);
      await gate.commit();
      const outcomes = await Promise.all([firstRun, secondRun]);
      const rows = await observer.$count(
        assessmentAttempts,
        eq(assessmentAttempts.assessmentId, bucket.assessmentId),
      );
      return { outcomes, rows };
    } finally {
      await gate.rollback();
      await first.rollback();
      await second.rollback();
    }
  }

  it('bulk inserts in opposite orders deadlock safely: one is refused whole, one commits', async () => {
    const { outcomes, rows } = await raceBulkInserts(false);

    expect(outcomes).toContain('committed');
    expect(outcomes).toContainEqual({ code: SQLSTATE.deadlockDetected, constraint: null });
    // Three rows from the winner, none from the loser.
    expect(rows).toBe(3);
  }, 25_000);

  it('bulk inserts sorted by expert id both commit', async () => {
    const { outcomes, rows } = await raceBulkInserts(true);

    expect(outcomes).toEqual(['committed', 'committed']);
    expect(rows).toBe(6);
  }, 25_000);
});

describe('an attempt needs a published version that exists', () => {
  it('refuses a version that does not exist', async () => {
    const { bucket } = await setUp(null);

    const rejection = await rejectionOf(
      observer
        .insert(assessmentAttempts)
        .values({ ...bucket, assessmentVersionId: newId(), attemptNumber: 1 }),
    );

    expect(rejection).toEqual(NOT_PUBLISHED);
  });

  it('refuses a draft committed between the version check and the foreign key check', async () => {
    const { bucket, opsId } = await setUp(null);
    const draftId = newId();
    const drafter = await openTransaction(db);
    const gate = await openTransaction(db);
    const writer = await openTransaction(db);
    try {
      await drafter.tx.insert(assessmentVersions).values({
        id: draftId,
        assessmentId: bucket.assessmentId,
        version: 2,
        content: {},
        passScore: 70,
        createdBy: opsId,
      });
      // Same unique key as the writer's row, so a writer that gets past the
      // trigger stops here, before its foreign keys are checked.
      await gate.tx
        .insert(assessmentAttempts)
        .values({ ...bucket, attemptNumber: 1, status: 'expired' });
      const attempt = writer.tx
        .insert(assessmentAttempts)
        .values({
          ...bucket,
          assessmentVersionId: draftId,
          attemptNumber: 1,
          status: 'expired',
        })
        .execute();
      const rejection = rejectionOf(attempt);
      rejection.catch(() => {});
      await settledOrBlocked(rejection, observer, writer.pid, gate.pid);
      await drafter.commit();
      await gate.rollback();

      expect(await rejection).toEqual(NOT_PUBLISHED);
    } finally {
      await drafter.rollback();
      await gate.rollback();
      await writer.rollback();
    }
  });
});

function eventBy(expertId: string) {
  return {
    actorUserId: expertId,
    actorRole: 'expert' as const,
    type: 'attempt.started',
    subjectType: 'assessment_attempt',
    subjectId: newId(),
    expertId,
  };
}
