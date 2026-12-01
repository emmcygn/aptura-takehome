import { and, eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import { newId } from './ids.js';
import { runMigrations } from './migrate.js';
import {
  assessmentAdjustments,
  assessmentAttemptActions,
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentDecisions,
  assessmentStartReceipts,
} from './schema/index.js';
import { openTransaction } from './testing/concurrency.js';
import { loadTestEnv } from './testing/env.js';
import { makeAssessment, makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createScratchDatabase, migrationsUpTo } from './testing/scratch.js';
import { createTestDatabase } from './testing/test-database.js';

const MIGRATION = '20261201141057_assessment_delivery';
const HASH = 'a'.repeat(64);
const db = createDb(inject('databaseUrl'));
afterAll(() => db.$client.end());

const frozen = {
  code: SQLSTATE.restrictViolation,
  constraint: 'assessment_history_frozen',
};
const limitFrozen = {
  code: SQLSTATE.restrictViolation,
  constraint: 'assessment_original_time_limit_frozen',
};
const adjustmentFrozen = {
  code: SQLSTATE.restrictViolation,
  constraint: 'assessment_adjustment_frozen',
};
const erased = {
  code: SQLSTATE.restrictViolation,
  constraint: 'expert_personal_data_erased',
};

async function setUp(target: Db = db) {
  const ops = await makeUser(target, 'ops');
  const expert = await makeUser(target, 'expert');
  const { assessment, version } = await makeAssessment(target, ops.id, { maxAttempts: null });
  const attemptId = newId();
  await target.insert(assessmentAttempts).values({
    id: attemptId,
    expertId: expert.id,
    assessmentId: assessment.id,
    assessmentVersionId: version.id,
    attemptNumber: 1,
    awaiting: 'expert',
  });
  return { ops, expert, assessment, version, attemptId };
}
type Fixture = Awaited<ReturnType<typeof setUp>>;

/** One valid row for each child table, with every private column filled in. */
const rows = {
  delivery: (f: Fixture) => ({
    attemptId: f.attemptId,
    expertId: f.expert.id,
    lastSaveHash: HASH,
  }),
  receipt: (f: Fixture) => ({
    attemptId: f.attemptId,
    expertId: f.expert.id,
    requestId: newId(),
    inputHash: HASH,
  }),
  decision: (f: Fixture, revision = 1) => ({
    attemptId: f.attemptId,
    expertId: f.expert.id,
    revision,
    source: 'review' as const,
    score: 72.5,
    passed: true,
    marks: { first: 3 },
    feedback: 'Shared feedback',
    internalNote: 'Private note',
    reason: 'A private reason',
    requestId: newId(),
    inputHash: HASH,
    decidedBy: f.ops.id,
  }),
  action: (f: Fixture) => ({
    attemptId: f.attemptId,
    expertId: f.expert.id,
    action: 'voided' as const,
    reason: 'A private reason',
    requestId: newId(),
    inputHash: HASH,
    actorId: f.ops.id,
  }),
  adjustment: (f: Fixture) => ({
    expertId: f.expert.id,
    assessmentId: f.assessment.id,
    status: 'requested' as const,
    requestId: newId(),
  }),
};

async function insertAll(target: Db | Tx, f: Fixture) {
  await target.insert(assessmentAttemptDelivery).values(rows.delivery(f));
  await target.insert(assessmentStartReceipts).values(rows.receipt(f));
  await target.insert(assessmentDecisions).values(rows.decision(f));
  await target.insert(assessmentAttemptActions).values(rows.action(f));
  await target.insert(assessmentAdjustments).values(rows.adjustment(f));
}

/** What the module's erasure hook does, run where the core runs hooks. */
async function clearDelivery(tx: Tx, expertId: string) {
  await tx
    .update(assessmentAttemptDelivery)
    .set({ lastSaveHash: null })
    .where(eq(assessmentAttemptDelivery.expertId, expertId));
  await tx
    .update(assessmentStartReceipts)
    .set({ inputHash: null })
    .where(eq(assessmentStartReceipts.expertId, expertId));
  await tx
    .update(assessmentDecisions)
    .set({ marks: null, feedback: null, internalNote: null, reason: null, inputHash: null })
    .where(eq(assessmentDecisions.expertId, expertId));
  await tx
    .update(assessmentAttemptActions)
    .set({ reason: null, inputHash: null })
    .where(eq(assessmentAttemptActions.expertId, expertId));
  await tx.delete(assessmentAdjustments).where(eq(assessmentAdjustments.expertId, expertId));
}

function erase(tx: Tx, f: Fixture, then?: () => Promise<void>) {
  return eraseExpertPersonalData(
    tx,
    f.expert.id,
    { actorUserId: f.ops.id },
    {
      async eraseModuleData(inner) {
        await clearDelivery(inner, f.expert.id);
        await then?.();
      },
    },
  );
}

async function readDecision(attemptId: string) {
  const [row] = await db
    .select()
    .from(assessmentDecisions)
    .where(eq(assessmentDecisions.attemptId, attemptId));
  return row;
}

describe('child row ownership', () => {
  it.each(['delivery', 'receipt', 'decision', 'action'] as const)(
    'refuses a %s row that names another expert',
    async (table) => {
      const f = await setUp();
      const other = { ...f, expert: await makeUser(db, 'expert') };
      const insert = {
        delivery: () => db.insert(assessmentAttemptDelivery).values(rows.delivery(other)),
        receipt: () => db.insert(assessmentStartReceipts).values(rows.receipt(other)),
        decision: () => db.insert(assessmentDecisions).values(rows.decision(other)),
        action: () => db.insert(assessmentAttemptActions).values(rows.action(other)),
      }[table];
      expect(await rejectionOf(insert())).toEqual({
        code: SQLSTATE.checkViolation,
        constraint: 'assessment_attempt_child_owner',
      });
    },
  );

  it('refuses to move a delivery row to another expert or attempt', async () => {
    const f = await setUp();
    const other = await setUp();
    await db.insert(assessmentAttemptDelivery).values(rows.delivery(f));
    const own = eq(assessmentAttemptDelivery.attemptId, f.attemptId);
    for (const change of [{ expertId: other.expert.id }, { attemptId: other.attemptId }]) {
      expect(
        (await rejectionOf(db.update(assessmentAttemptDelivery).set(change).where(own))).constraint,
      ).toBe('assessment_attempt_child_owner');
    }
  });

  it('can rely on the attempt, because its expert cannot change', async () => {
    const f = await setUp();
    const other = await makeUser(db, 'expert');
    expect(
      (
        await rejectionOf(
          db
            .update(assessmentAttempts)
            .set({ expertId: other.id })
            .where(eq(assessmentAttempts.id, f.attemptId)),
        )
      ).code,
    ).toBe(SQLSTATE.restrictViolation);
  });
});

describe('append-only history', () => {
  it('refuses to change or delete receipts, decisions and actions', async () => {
    const f = await setUp();
    await insertAll(db, f);
    const decision = eq(assessmentDecisions.attemptId, f.attemptId);
    const statements = [
      db.update(assessmentDecisions).set({ score: 99 }).where(decision),
      db.update(assessmentDecisions).set({ passed: false }).where(decision),
      db.update(assessmentDecisions).set({ revision: 2 }).where(decision),
      db.update(assessmentDecisions).set({ id: newId() }).where(decision),
      db
        .update(assessmentDecisions)
        .set({ createdAt: new Date(0) })
        .where(decision),
      db.delete(assessmentDecisions).where(decision),
      db
        .update(assessmentStartReceipts)
        .set({ requestId: newId() })
        .where(eq(assessmentStartReceipts.attemptId, f.attemptId)),
      db.delete(assessmentStartReceipts).where(eq(assessmentStartReceipts.attemptId, f.attemptId)),
      db
        .update(assessmentAttemptActions)
        .set({ action: 'ended' })
        .where(eq(assessmentAttemptActions.attemptId, f.attemptId)),
      db
        .delete(assessmentAttemptActions)
        .where(eq(assessmentAttemptActions.attemptId, f.attemptId)),
    ];
    for (const statement of statements) expect(await rejectionOf(statement)).toEqual(frozen);
  });

  it('lets private columns be cleared one at a time, but never changed or refilled', async () => {
    const f = await setUp();
    await db.insert(assessmentDecisions).values(rows.decision(f));
    const decision = eq(assessmentDecisions.attemptId, f.attemptId);
    const update = (change: Partial<typeof assessmentDecisions.$inferInsert>) =>
      db.update(assessmentDecisions).set(change).where(decision);

    expect(await rejectionOf(update({ reason: 'Another reason' }))).toEqual(frozen);
    expect(await rejectionOf(update({ marks: { first: 4 } }))).toEqual(frozen);
    // Clearing one column must not let another change in the same statement.
    expect(await rejectionOf(update({ reason: null, feedback: 'Changed' }))).toEqual(frozen);
    expect(await rejectionOf(update({ reason: null, score: 10 }))).toEqual(frozen);

    await update({ reason: null });
    expect(await readDecision(f.attemptId)).toMatchObject({
      reason: null,
      feedback: 'Shared feedback',
      score: 72.5,
    });
    expect(await rejectionOf(update({ reason: 'Back again' }))).toEqual(frozen);
    await update({ marks: null, feedback: null, internalNote: null, inputHash: null });
    expect(await readDecision(f.attemptId)).toMatchObject({
      marks: null,
      feedback: null,
      internalNote: null,
      inputHash: null,
      score: 72.5,
      passed: true,
    });
  });

  it('refuses TRUNCATE, alone or through attempts, in every replication mode', async () => {
    // TRUNCATE locks whole tables, so in the shared database it can deadlock other test files.
    const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    const isolated = createDb(database.url, { max: 1 });
    try {
      for (const role of ['origin', 'replica']) {
        for (const [target, refusal] of [
          ['assessment_start_receipts', frozen],
          ['assessment_decisions', frozen],
          ['assessment_attempt_actions', frozen],
          ['assessment_attempt_delivery', limitFrozen],
          ['assessment_adjustments', adjustmentFrozen],
        ] as const) {
          const statement = isolated.transaction(async (tx) => {
            await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
            await tx.execute(sql.raw(`TRUNCATE public.${target}`));
          });
          expect(await rejectionOf(statement)).toEqual(refusal);
        }
        const cascade = isolated.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
          await tx.execute(sql`TRUNCATE public.assessment_attempts CASCADE`);
        });
        expect((await rejectionOf(cascade)).code).toBe(SQLSTATE.restrictViolation);
      }
    } finally {
      await isolated.$client.end();
      await database.drop();
    }
  }, 60_000);

  it('refuses to move receipts and actions, or to change or refill their private columns', async () => {
    const f = await setUp();
    const other = await setUp();
    await insertAll(db, f);
    const receipt = eq(assessmentStartReceipts.attemptId, f.attemptId);
    const action = eq(assessmentAttemptActions.attemptId, f.attemptId);
    const moved = { attemptId: other.attemptId, expertId: other.expert.id };
    const changed = 'b'.repeat(64);
    for (const statement of [
      db.update(assessmentStartReceipts).set(moved).where(receipt),
      db.update(assessmentAttemptActions).set(moved).where(action),
      db.update(assessmentStartReceipts).set({ inputHash: changed }).where(receipt),
      db.update(assessmentAttemptActions).set({ reason: 'Another reason' }).where(action),
    ]) {
      expect(await rejectionOf(statement)).toEqual(frozen);
    }
    await db.update(assessmentStartReceipts).set({ inputHash: null }).where(receipt);
    await db.update(assessmentAttemptActions).set({ reason: null }).where(action);
    for (const statement of [
      db.update(assessmentStartReceipts).set({ inputHash: HASH }).where(receipt),
      db.update(assessmentAttemptActions).set({ reason: 'Back again' }).where(action),
    ]) {
      expect(await rejectionOf(statement)).toEqual(frozen);
    }
  });

  it.each(['assessment_start_receipts', 'assessment_decisions', 'assessment_attempt_actions'])(
    'protects %s in replica mode too',
    async (table) => {
      const f = await setUp();
      await insertAll(db, f);
      for (const statement of [
        `UPDATE public.${table} SET created_at = created_at - interval '1 day' WHERE attempt_id = '${f.attemptId}'`,
        `DELETE FROM public.${table} WHERE attempt_id = '${f.attemptId}'`,
      ]) {
        const attempt = db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.execute(sql.raw(statement));
        });
        expect(await rejectionOf(attempt)).toEqual(frozen);
      }
    },
  );

  it('keeps the original time limit, even in replica mode', async () => {
    const f = await setUp();
    await db
      .insert(assessmentAttemptDelivery)
      .values({ ...rows.delivery(f), originalTimeLimitSeconds: 900 });
    const own = eq(assessmentAttemptDelivery.attemptId, f.attemptId);
    for (const originalTimeLimitSeconds of [1_800, null]) {
      for (const role of ['origin', 'replica']) {
        const attempt = db.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
          await tx.update(assessmentAttemptDelivery).set({ originalTimeLimitSeconds }).where(own);
        });
        expect(await rejectionOf(attempt)).toEqual(limitFrozen);
      }
    }
    // Another attempt by the same expert, with no delivery row of its own.
    const otherAttemptId = newId();
    const { assessment, version } = await makeAssessment(db, f.ops.id, { maxAttempts: null });
    await db.insert(assessmentAttempts).values({
      id: otherAttemptId,
      expertId: f.expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      attemptNumber: 1,
      awaiting: 'expert',
    });
    for (const role of ['origin', 'replica']) {
      const inRole = (work: (tx: Tx) => Promise<unknown>) =>
        rejectionOf(
          db.transaction(async (tx) => {
            await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
            await work(tx);
          }),
        );
      expect(
        await inRole((tx) =>
          tx.update(assessmentAttemptDelivery).set({ attemptId: otherAttemptId }).where(own),
        ),
      ).toEqual(limitFrozen);
      expect(await inRole((tx) => tx.delete(assessmentAttemptDelivery).where(own))).toEqual(
        limitFrozen,
      );
    }
    await db.update(assessmentAttemptDelivery).set({ markTries: 2 }).where(own);
  });
});

describe('erasure', () => {
  it('clears every private column after the account is marked erased, and runs twice', async () => {
    const f = await setUp();
    await insertAll(db, f);
    let markedFirst = false;
    for (let run = 1; run <= 2; run += 1) {
      await db.transaction((tx) =>
        erase(tx, f, async () => {
          const [user] = await tx.execute<{ erased: boolean }>(
            sql`SELECT anonymized_at IS NOT NULL AS erased FROM users WHERE id = ${f.expert.id}`,
          );
          markedFirst = user?.erased === true;
        }),
      );
    }
    expect(markedFirst).toBe(true);

    const [delivery] = await db
      .select()
      .from(assessmentAttemptDelivery)
      .where(eq(assessmentAttemptDelivery.attemptId, f.attemptId));
    const [receipt] = await db
      .select()
      .from(assessmentStartReceipts)
      .where(eq(assessmentStartReceipts.attemptId, f.attemptId));
    const [action] = await db
      .select()
      .from(assessmentAttemptActions)
      .where(eq(assessmentAttemptActions.attemptId, f.attemptId));
    expect(delivery).toMatchObject({ lastSaveHash: null });
    expect(receipt).toMatchObject({ inputHash: null });
    expect(action).toMatchObject({ reason: null, inputHash: null, action: 'voided' });
    expect(await readDecision(f.attemptId)).toMatchObject({
      marks: null,
      feedback: null,
      internalNote: null,
      reason: null,
      inputHash: null,
      score: 72.5,
      passed: true,
    });
    expect(
      await db
        .select()
        .from(assessmentAdjustments)
        .where(eq(assessmentAdjustments.expertId, f.expert.id)),
    ).toEqual([]);
  });

  it('puts everything back when the erasure rolls back', async () => {
    const f = await setUp();
    await insertAll(db, f);
    await expect(
      db.transaction((tx) => erase(tx, f, () => Promise.reject(new Error('stop here')))),
    ).rejects.toThrow('stop here');
    expect(await readDecision(f.attemptId)).toMatchObject({
      reason: 'A private reason',
      inputHash: HASH,
    });
    expect(
      await db
        .select()
        .from(assessmentAdjustments)
        .where(eq(assessmentAdjustments.expertId, f.expert.id)),
    ).toHaveLength(1);
  });

  it('refuses every new child row afterwards', async () => {
    const f = await setUp();
    await db.transaction((tx) => erase(tx, f));
    for (const statement of [
      db.insert(assessmentAttemptDelivery).values(rows.delivery(f)),
      db.insert(assessmentStartReceipts).values(rows.receipt(f)),
      db.insert(assessmentDecisions).values(rows.decision(f)),
      db.insert(assessmentAttemptActions).values(rows.action(f)),
      db.insert(assessmentAdjustments).values(rows.adjustment(f)),
    ]) {
      expect(await rejectionOf(statement)).toEqual(erased);
    }
  });

  it('refuses a new save hash, but still lets marking state change', async () => {
    const f = await setUp();
    await db.insert(assessmentAttemptDelivery).values(rows.delivery(f));
    await db.transaction((tx) => erase(tx, f));
    const own = eq(assessmentAttemptDelivery.attemptId, f.attemptId);
    expect(
      await rejectionOf(
        db.update(assessmentAttemptDelivery).set({ lastSaveHash: HASH }).where(own),
      ),
    ).toEqual(erased);
    await db.update(assessmentAttemptDelivery).set({ markTries: 1 }).where(own);
    const [row] = await db.select().from(assessmentAttemptDelivery).where(own);
    expect(row).toMatchObject({ lastSaveHash: null, markTries: 1 });
  });

  it('refuses to change an adjustment that a faulty erasure left behind', async () => {
    const f = await setUp();
    await db.insert(assessmentAdjustments).values(rows.adjustment(f));
    // No module hook, so the row is still there.
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, f.expert.id, { actorUserId: f.ops.id }),
    );
    expect(
      await rejectionOf(
        db
          .update(assessmentAdjustments)
          .set({ status: 'approved', percent: 50, decidedBy: f.ops.id, decidedAt: new Date() })
          .where(eq(assessmentAdjustments.expertId, f.expert.id)),
      ),
    ).toEqual(erased);
  });

  it('waits for a writer that started first, then clears what it wrote', async () => {
    const f = await setUp();
    const writer = await openTransaction(db);
    const eraser = await openTransaction(db);
    try {
      await writer.tx.insert(assessmentDecisions).values(rows.decision(f));
      const erasing = erase(eraser.tx, f);
      void erasing.catch(() => {});
      await expect
        .poll(
          async () => {
            const [activity] = await db.execute<{ blockers: number[]; query: string }>(sql`
              SELECT pg_blocking_pids(pid) AS blockers, query
              FROM pg_stat_activity WHERE pid = ${eraser.pid}
            `);
            return (
              activity?.blockers.includes(writer.pid) === true &&
              /from "users".*for update/i.test(activity.query)
            );
          },
          { timeout: 4_000 },
        )
        .toBe(true);
      await writer.commit();
      await erasing;
      await eraser.commit();
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }
    expect(await readDecision(f.attemptId)).toMatchObject({ reason: null, score: 72.5 });
  });

  it('makes a writer that started second wait, then refuses it', async () => {
    const f = await setUp();
    const eraser = await openTransaction(db);
    const writer = await openTransaction(db);
    try {
      await erase(eraser.tx, f);
      const writing = rejectionOf(writer.tx.insert(assessmentDecisions).values(rows.decision(f)));
      void writing.catch(() => {});
      await expect
        .poll(
          async () => {
            const [activity] = await db.execute<{ blockers: number[] }>(sql`
              SELECT pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
              WHERE pid = ${writer.pid}
            `);
            return activity?.blockers.includes(eraser.pid) === true;
          },
          { timeout: 4_000 },
        )
        .toBe(true);
      await eraser.commit();
      expect(await writing).toEqual(erased);
    } finally {
      await writer.rollback();
      await eraser.rollback();
    }
    expect(await readDecision(f.attemptId)).toBeUndefined();
  });
});

describe('checks', () => {
  it('allows one request and one approval for each expert and assessment', async () => {
    const f = await setUp();
    const decided = {
      decidedBy: f.ops.id,
      decidedAt: new Date(),
      decisionRequestId: newId(),
      decisionHash: HASH,
    };
    const approved = { ...rows.adjustment(f), status: 'approved' as const, percent: 50 };
    await db.insert(assessmentAdjustments).values(rows.adjustment(f));
    await db.insert(assessmentAdjustments).values({ ...approved, ...decided });
    expect(
      (await rejectionOf(db.insert(assessmentAdjustments).values(rows.adjustment(f)))).constraint,
    ).toBe('assessment_adjustments_one_request_idx');
    expect(
      (
        await rejectionOf(
          db.insert(assessmentAdjustments).values({
            ...approved,
            ...decided,
            requestId: newId(),
            decisionRequestId: newId(),
          }),
        )
      ).constraint,
    ).toBe('assessment_adjustments_one_approval_idx');
  });

  it('refuses to insert extra time without what its replay needs, even in replica mode', async () => {
    const f = await setUp();
    const decided = {
      decidedBy: f.ops.id,
      decidedAt: new Date(),
      decisionRequestId: newId(),
      decisionHash: HASH,
    };
    const approved = { ...decided, status: 'approved' as const, percent: 50 };
    const withdrawn = {
      ...approved,
      status: 'withdrawn' as const,
      withdrawnBy: f.ops.id,
      withdrawnAt: new Date(),
      withdrawalRequestId: newId(),
      withdrawalHash: HASH,
    };
    for (const values of [
      { withdrawalHash: HASH },
      { ...approved, decisionRequestId: null },
      { ...approved, decisionHash: null },
      { ...approved, withdrawalHash: HASH },
      { ...decided, status: 'declined' as const, decisionHash: null },
      { ...approved, status: 'replaced' as const, decisionRequestId: null },
      { ...withdrawn, withdrawalHash: null },
      { ...withdrawn, decisionHash: null },
    ]) {
      for (const role of ['origin', 'replica']) {
        const attempt = db.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
          await tx.insert(assessmentAdjustments).values({ ...rows.adjustment(f), ...values });
        });
        expect(await rejectionOf(attempt)).toEqual({
          code: SQLSTATE.checkViolation,
          constraint: 'assessment_adjustment_incomplete',
        });
      }
    }
    await db.insert(assessmentAdjustments).values({ ...rows.adjustment(f), ...withdrawn });
  });

  it('refuses a percentage we do not offer, and a decision with no decider', async () => {
    const f = await setUp();
    const row = {
      ...rows.adjustment(f),
      status: 'approved' as const,
      decisionRequestId: newId(),
      decisionHash: HASH,
    };
    const decided = { decidedBy: f.ops.id, decidedAt: new Date() };
    for (const percent of [null, 10, 75]) {
      expect(
        (
          await rejectionOf(
            db.insert(assessmentAdjustments).values({ ...row, ...decided, percent }),
          )
        ).constraint,
      ).toBe('assessment_adjustments_percent_check');
    }
    expect(
      (await rejectionOf(db.insert(assessmentAdjustments).values({ ...row, percent: 25 })))
        .constraint,
    ).toBe('assessment_adjustments_decided_check');
  });

  it('allows an unknown score only on a first answer-key result', async () => {
    const f = await setUp();
    const keyed = {
      attemptId: f.attemptId,
      expertId: f.expert.id,
      source: 'answer_key' as const,
      score: null,
      passed: false,
    };
    const refusal = { constraint: 'assessment_decisions_score_known_check' };
    for (const row of [
      { ...rows.decision(f), score: null },
      { ...rows.decision(f), source: 'correction' as const, score: null },
      { ...keyed, revision: 2 },
    ]) {
      expect(await rejectionOf(db.insert(assessmentDecisions).values(row))).toMatchObject(refusal);
    }
    await db.insert(assessmentDecisions).values({ ...keyed, revision: 1 });
    await db
      .insert(assessmentDecisions)
      .values({ ...rows.decision(f, 2), source: 'correction', score: 80 });
    const saved = await db
      .select({ revision: assessmentDecisions.revision, score: assessmentDecisions.score })
      .from(assessmentDecisions)
      .where(eq(assessmentDecisions.attemptId, f.attemptId))
      .orderBy(assessmentDecisions.revision);
    expect(saved).toEqual([
      { revision: 1, score: null },
      { revision: 2, score: 80 },
    ]);
  });

  it('keeps approvals and withdrawals apart, and refuses a reused request ID', async () => {
    const f = await setUp();
    const other = await setUp();
    const decisionRequestId = newId();
    const approved = (fixture: Fixture) => ({
      ...rows.adjustment(fixture),
      status: 'approved' as const,
      percent: 50,
      decidedBy: f.ops.id,
      decidedAt: new Date(),
      decisionRequestId: newId(),
      decisionHash: HASH,
    });
    await db.insert(assessmentAdjustments).values({ ...approved(f), decisionRequestId });
    expect(
      (
        await rejectionOf(
          db.insert(assessmentAdjustments).values({ ...approved(other), decisionRequestId }),
        )
      ).constraint,
    ).toBe('assessment_adjustments_decision_request_idx');

    const own = eq(assessmentAdjustments.expertId, f.expert.id);
    const withdrawal = {
      withdrawnBy: f.ops.id,
      withdrawnAt: new Date(),
      withdrawalRequestId: newId(),
      withdrawalHash: HASH,
    };
    for (const [change, constraint] of [
      [{ status: 'withdrawn' as const }, 'assessment_adjustment_frozen'],
      [withdrawal, 'assessment_adjustment_frozen'],
      [{ ...withdrawal, withdrawalHash: null }, 'assessment_adjustments_withdrawn_check'],
      [
        { ...withdrawal, status: 'withdrawn' as const, withdrawalRequestId: null },
        'assessment_adjustments_withdrawn_check',
      ],
    ] as const) {
      expect(
        (await rejectionOf(db.update(assessmentAdjustments).set(change).where(own))).constraint,
      ).toBe(constraint);
    }
    await db
      .update(assessmentAdjustments)
      .set({ ...withdrawal, status: 'withdrawn' })
      .where(own);
    const [row] = await db.select().from(assessmentAdjustments).where(own);
    expect(row).toMatchObject({ decisionRequestId, decisionHash: HASH, percent: 50 });

    await db.insert(assessmentAdjustments).values(approved(other));
    expect(
      (
        await rejectionOf(
          db
            .update(assessmentAdjustments)
            .set({ ...withdrawal, status: 'withdrawn' })
            .where(eq(assessmentAdjustments.expertId, other.expert.id)),
        )
      ).constraint,
    ).toBe('assessment_adjustments_withdrawal_request_idx');
  });

  it('keeps extra time until its expert is erased, even in replica mode', async () => {
    const f = await setUp();
    const own = eq(assessmentAdjustments.expertId, f.expert.id);
    await db.insert(assessmentAdjustments).values(rows.adjustment(f));
    for (const role of ['origin', 'replica']) {
      for (const work of [
        (tx: Tx) => tx.delete(assessmentAdjustments).where(own),
        (tx: Tx) => tx.update(assessmentAdjustments).set({ status: 'replaced' }).where(own),
      ]) {
        const attempt = db.transaction(async (tx) => {
          await tx.execute(sql.raw(`SET LOCAL session_replication_role = ${role}`));
          await work(tx);
        });
        expect(await rejectionOf(attempt)).toEqual(adjustmentFrozen);
      }
    }
    await db.transaction((tx) => erase(tx, f));
    expect(await db.select().from(assessmentAdjustments).where(own)).toEqual([]);
  });

  it('lets extra time move only forwards, and never changes a saved decision', async () => {
    const decided = (f: Fixture, status: 'approved' | 'declined') => ({
      status,
      percent: status === 'approved' ? 50 : null,
      decidedBy: f.ops.id,
      decidedAt: new Date(),
      decisionRequestId: newId(),
      decisionHash: HASH,
    });
    const withdrawn = (f: Fixture) => ({
      status: 'withdrawn' as const,
      withdrawnBy: f.ops.id,
      withdrawnAt: new Date(),
      withdrawalRequestId: newId(),
      withdrawalHash: HASH,
    });
    type Change = Partial<typeof assessmentAdjustments.$inferInsert>;
    /** Takes a new request through `steps`, then tries each change that must fail. */
    const check = async (
      steps: (f: Fixture) => Change[],
      refusedChanges: (f: Fixture) => Change[],
    ) => {
      const f = await setUp();
      const own = eq(assessmentAdjustments.expertId, f.expert.id);
      await db.insert(assessmentAdjustments).values(rows.adjustment(f));
      for (const step of steps(f)) await db.update(assessmentAdjustments).set(step).where(own);
      for (const change of refusedChanges(f)) {
        expect(await rejectionOf(db.update(assessmentAdjustments).set(change).where(own))).toEqual({
          code: SQLSTATE.restrictViolation,
          constraint: 'assessment_adjustment_frozen',
        });
      }
      await db.transaction((tx) => erase(tx, f));
      expect(await db.select().from(assessmentAdjustments).where(own)).toEqual([]);
    };
    const reopened: Change = { status: 'requested', percent: null };

    await check(
      () => [],
      (f) => [
        withdrawn(f),
        { requestId: newId() },
        { decisionHash: HASH },
        { ...decided(f, 'approved'), decisionRequestId: null },
        { ...decided(f, 'declined'), decisionHash: null },
      ],
    );
    await check(
      (f) => [decided(f, 'approved')],
      (f) => [
        reopened,
        { ...decided(f, 'declined') },
        { percent: 100 },
        { appliedToOpen: true },
        { decisionRequestId: newId() },
        { withdrawalHash: HASH },
        { status: 'replaced', withdrawalHash: HASH },
        { ...withdrawn(f), withdrawalHash: null },
        { ...withdrawn(f), decisionHash: 'b'.repeat(64) },
      ],
    );
    await check(
      (f) => [decided(f, 'approved'), { status: 'replaced' }],
      (f) => [{ status: 'approved' }, withdrawn(f)],
    );
    await check(
      (f) => [decided(f, 'approved'), withdrawn(f)],
      () => [
        {
          status: 'approved',
          withdrawnBy: null,
          withdrawnAt: null,
          withdrawalRequestId: null,
          withdrawalHash: null,
        },
        { withdrawalHash: 'b'.repeat(64) },
      ],
    );
    await check(
      (f) => [decided(f, 'declined')],
      (f) => [reopened, decided(f, 'approved'), withdrawn(f)],
    );
  });

  it('allows the same revision on different attempts, but only once on each', async () => {
    const f = await setUp();
    const other = await setUp();
    await db.insert(assessmentDecisions).values(rows.decision(f));
    await db.insert(assessmentDecisions).values(rows.decision(other));
    expect(
      (await rejectionOf(db.insert(assessmentDecisions).values(rows.decision(f)))).constraint,
    ).toBe('assessment_decisions_revision_unique');
    expect(
      (
        await rejectionOf(
          db.insert(assessmentDecisions).values({ ...rows.decision(f, 2), source: 'answer_key' }),
        )
      ).constraint,
    ).toBe('assessment_decisions_actor_check');
  });
});

describe('upgrading a database that already has attempts', () => {
  it('keeps them, adds nothing to them, and guards what is written next', async () => {
    const scratch = await createScratchDatabase(loadTestEnv().DATABASE_URL);
    const upgraded = createDb(scratch.url, { max: 2 });
    try {
      await runMigrations(upgraded, {
        migrationsFolder: migrationsUpTo(MIGRATION, { inclusive: false }),
      });
      const f = await setUp(upgraded);
      const readAttempts = () =>
        upgraded.execute<{ row: string }>(
          sql`SELECT to_jsonb(a)::text AS row FROM assessment_attempts a ORDER BY id`,
        );
      const before = [...(await readAttempts())];
      expect(before).toHaveLength(1);

      expect(
        await runMigrations(upgraded, { migrationsFolder: migrationsUpTo(MIGRATION) }),
      ).toHaveLength(1);
      expect([...(await readAttempts())]).toEqual(before);
      const [counts] = await upgraded.execute<{ total: number }>(sql`
        SELECT ((SELECT count(*) FROM assessment_attempt_delivery)
          + (SELECT count(*) FROM assessment_start_receipts)
          + (SELECT count(*) FROM assessment_decisions)
          + (SELECT count(*) FROM assessment_attempt_actions)
          + (SELECT count(*) FROM assessment_adjustments))::int AS total
      `);
      expect(counts?.total).toBe(0);

      await insertAll(upgraded, f);
      const decision = and(
        eq(assessmentDecisions.attemptId, f.attemptId),
        eq(assessmentDecisions.revision, 1),
      );
      expect(
        await rejectionOf(upgraded.update(assessmentDecisions).set({ score: 1 }).where(decision)),
      ).toEqual(frozen);
      await upgraded.transaction((tx) => erase(tx, f));
      const [cleared] = await upgraded.select().from(assessmentDecisions).where(decision);
      expect(cleared).toMatchObject({ reason: null, marks: null, score: 72.5 });
    } finally {
      await upgraded.$client.end();
      await scratch.drop();
    }
  }, 60_000);
});
