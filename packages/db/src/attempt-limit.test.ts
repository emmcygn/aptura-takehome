import { and, eq, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { assessmentAttempts, assessmentVersions, events, users } from './schema/index.js';
import { openTransaction, settledOrBlocked, untilBlocked } from './testing/concurrency.js';
import {
  SQLSTATE,
  makeAssessment,
  makeUser,
  rejectionOf,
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

    const rejection = await rejectionOf(
      observer
        .update(assessmentAttempts)
        .set({ status: 'expired' })
        .where(eq(assessmentAttempts.expertId, bucket.expertId)),
    );

    expect(rejection).toEqual(OVER_LIMIT);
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

  it('does not count the row being changed, and leaves ordinary updates alone', async () => {
    const { bucket, opsId } = await setUp(1);
    const sameLimit = await addVersion(bucket, opsId, 2, 1);
    const id = await addAttempt(bucket, 1, 'expired');
    const where = eq(assessmentAttempts.id, id);

    // Moves within the bucket, changes status between counted states, gives
    // the try back and takes it again. None of these adds an attempt.
    await observer.update(assessmentAttempts).set({ assessmentVersionId: sameLimit }).where(where);
    await observer
      .update(assessmentAttempts)
      .set({ status: 'submitted', submittedAt: new Date() })
      .where(where);
    await observer.update(assessmentAttempts).set({ status: 'voided' }).where(where);
    await observer.update(assessmentAttempts).set({ status: 'expired' }).where(where);

    expect(await countedAttempts(bucket)).toBe(1);
  });

  it('lets only one of two racing un-voids through', async () => {
    const { bucket } = await setUp(1);
    const ids = [await addAttempt(bucket, 1, 'voided'), await addAttempt(bucket, 2, 'voided')];
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    try {
      const unvoid = (tx: typeof first.tx, id: string | undefined) =>
        tx
          .update(assessmentAttempts)
          .set({ status: 'expired' })
          .where(eq(assessmentAttempts.id, id ?? ''))
          .execute();
      await unvoid(first.tx, ids[0]);
      const late = rejectionOf(unvoid(second.tx, ids[1]));
      await settledOrBlocked(late, observer, second.pid, first.pid);
      await first.commit();

      expect(await late).toEqual(OVER_LIMIT);
      await second.rollback();
      expect(await countedAttempts(bucket)).toBe(1);
    } finally {
      await first.rollback();
      await second.rollback();
    }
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
  it('attempt, then the expert-authored event: does not deadlock with erasure', async () => {
    const { bucket } = await setUp(2);
    const writer = await openTransaction(db);
    const eraser = await openTransaction(db);
    try {
      await writer.tx
        .insert(assessmentAttempts)
        .values({ ...bucket, attemptNumber: 1, status: 'expired' });
      const erasure = eraseExpertPersonalData(eraser.tx, bucket.expertId, { actorUserId: null });
      erasure.catch(() => {});
      await untilBlocked(observer, eraser.pid, writer.pid);
      await writer.tx.insert(events).values(eventBy(bucket.expertId));
      await writer.commit();
      await erasure;
      await eraser.commit();
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }

    expect(await isErased(bucket.expertId)).toBe(true);
  });

  it('event first, then the attempt: does not deadlock with erasure either', async () => {
    const { bucket } = await setUp(2);
    const writer = await openTransaction(db);
    const eraser = await openTransaction(db);
    try {
      await writer.tx.insert(events).values(eventBy(bucket.expertId));
      const erasure = eraseExpertPersonalData(eraser.tx, bucket.expertId, { actorUserId: null });
      erasure.catch(() => {});
      await untilBlocked(observer, eraser.pid, writer.pid);
      await writer.tx
        .insert(assessmentAttempts)
        .values({ ...bucket, attemptNumber: 1, status: 'expired' });
      await writer.commit();
      await erasure;
      await eraser.commit();
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }

    expect(await isErased(bucket.expertId)).toBe(true);
  });

  /**
   * Two single-statement bulk inserts, each stopped half-way by a locked
   * expert ("gate") that the test releases once both are stopped.
   */
  async function raceBulkInserts(orders: (low: string, high: string) => [string[], string[]]) {
    const { bucket } = await setUp(5);
    const [low, high] = [
      (await makeUser(observer, 'expert')).id,
      (await makeUser(observer, 'expert')).id,
    ].sort() as [string, string];
    const gates = [await makeUser(observer, 'expert'), await makeUser(observer, 'expert')];
    const [firstOrder, secondOrder] = orders(low, high);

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
      const rows = [before, gateId, after].map((expertId) => ({
        ...bucket,
        expertId: expertId ?? '',
        attemptNumber,
        status: 'expired' as const,
      }));
      try {
        await transaction.tx.insert(assessmentAttempts).values(rows);
        await transaction.commit();
        return 'committed';
      } catch (error) {
        await transaction.rollback();
        return rejectionOf(Promise.reject(error));
      }
    };
    try {
      for (const { id } of gates) {
        await gate.tx.execute(sql`SELECT 1 FROM users WHERE id = ${id} FOR NO KEY UPDATE`);
        await gate.tx.execute(
          sql`SELECT 1 FROM expert_profiles WHERE user_id = ${id} FOR NO KEY UPDATE`,
        );
      }
      const firstRun = bulkInsert(first, firstOrder, gates[0]?.id ?? '', 1);
      await untilBlocked(observer, first.pid, gate.pid);
      const secondRun = bulkInsert(second, secondOrder, gates[1]?.id ?? '', 2);
      // Opposite orders: second stops at its gate. Same order: it already
      // waits for first. Either way it is blocked before the gates open.
      await untilBlocked(observer, second.pid, gate.pid, first.pid);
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
    const { outcomes, rows } = await raceBulkInserts((low, high) => [
      [low, high],
      [high, low],
    ]);

    expect(outcomes).toContain('committed');
    expect(outcomes).toContainEqual({ code: SQLSTATE.deadlockDetected, constraint: null });
    // Three rows from the winner, none from the loser.
    expect(rows).toBe(3);
  });

  it('bulk inserts sorted by expert id both commit', async () => {
    const { outcomes, rows } = await raceBulkInserts((low, high) => [
      [low, high],
      [low, high],
    ]);

    expect(outcomes).toEqual(['committed', 'committed']);
    expect(rows).toBe(6);
  });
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

async function isErased(expertId: string): Promise<boolean> {
  const [row] = await observer.select().from(users).where(eq(users.id, expertId));
  return row?.anonymizedAt != null;
}
