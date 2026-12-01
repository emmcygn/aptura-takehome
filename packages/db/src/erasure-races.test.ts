import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db, type Tx } from './client.js';
import { eraseExpertPersonalData } from './erasure.js';
import {
  ExpertErasedError,
  lockExpertForPersonalData,
  lockExpertsForPersonalData,
} from './expert-lock.js';
import { newId } from './ids.js';
import {
  applications,
  assessmentAttempts,
  contracts,
  expertProfiles,
  files,
  identityVerifications,
  integritySignals,
  notes,
  notifications,
  offers,
  projectAssignments,
  sessions,
  users,
} from './schema/index.js';
import { openTransaction, untilBlocked } from './testing/concurrency.js';
import {
  SQLSTATE,
  makeApplication,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeProject,
  makeUser,
  rejectionOf,
  type Rejection,
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

/*
 * Finding 7 of the second review: personal data must not come back after
 * erasure. Each race is stepped with pg_blocking_pids, in both orders, for a
 * writer that takes the shared lock and for one that forgets to.
 */

const ERASED: Rejection = {
  code: SQLSTATE.restrictViolation,
  constraint: 'expert_personal_data_erased',
};

let db: Db;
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

const erase = (tx: Tx, expertId: string) =>
  eraseExpertPersonalData(tx, expertId, { actorUserId: null });

/** An expert with a submitted attempt and a pending identity check. */
async function makeExpertWithWork(): Promise<string> {
  const ops = await makeUser(observer, 'ops');
  const expert = await makeUser(observer, 'expert');
  const { assessment, version } = await makeAssessment(observer, ops.id);
  await observer.insert(assessmentAttempts).values({
    expertId: expert.id,
    assessmentId: assessment.id,
    assessmentVersionId: version.id,
    attemptNumber: 1,
    status: 'submitted',
    submittedAt: new Date(),
    responses: { q1: 'SECRET answer' },
  });
  await observer
    .insert(identityVerifications)
    .values({ expertId: expert.id, provider: 'fake', providerReference: newId() });
  return expert.id;
}

const lateWrites: {
  name: string;
  write: (tx: Tx, expertId: string) => Promise<unknown>;
}[] = [
  {
    name: 'a late grading result',
    write: (tx, expertId) =>
      tx
        .update(assessmentAttempts)
        .set({
          status: 'graded',
          gradedAt: new Date(),
          finalScore: 80,
          passed: true,
          grading: { feedback: 'SECRET feedback' },
        })
        .where(eq(assessmentAttempts.expertId, expertId)),
  },
  {
    name: 'a late identity result',
    write: (tx, expertId) =>
      tx
        .update(identityVerifications)
        .set({
          status: 'approved',
          completedAt: new Date(),
          documentType: 'SECRET passport',
          resultSummary: { name: 'SECRET' },
        })
        .where(eq(identityVerifications.expertId, expertId)),
  },
  {
    name: 'a profile edit',
    write: (tx, expertId) =>
      tx
        .update(expertProfiles)
        .set({ legalName: 'SECRET name', phone: '+44 20 7946 0000' })
        .where(eq(expertProfiles.userId, expertId)),
  },
];

async function secretsLeft(expertId: string): Promise<number> {
  const [row] = await observer.execute<{ total: number }>(sql`
    SELECT (
      (SELECT count(*) FROM assessment_attempts t
        WHERE expert_id = ${expertId} AND t::text LIKE '%SECRET%')
      + (SELECT count(*) FROM identity_verifications t
        WHERE expert_id = ${expertId} AND t::text LIKE '%SECRET%')
      + (SELECT count(*) FROM expert_profiles t
        WHERE user_id = ${expertId} AND (t::text LIKE '%SECRET%' OR phone IS NOT NULL))
    )::int AS total
  `);
  return row?.total ?? -1;
}

for (const { name, write } of lateWrites) {
  describe(`${name} against erasure`, () => {
    for (const locked of [true, false]) {
      const writer = locked ? 'a writer that takes the lock' : 'a writer that forgets the lock';

      it(`${writer} goes first: erasure waits, then clears it`, async () => {
        const expertId = await makeExpertWithWork();
        const writing = await openTransaction(db);
        const erasing = await openTransaction(db);
        try {
          if (locked) await lockExpertForPersonalData(writing.tx, expertId);
          await write(writing.tx, expertId);
          const erasure = erase(erasing.tx, expertId);
          erasure.catch(() => {});
          await untilBlocked(observer, erasing.pid, writing.pid);
          await writing.commit();
          await erasure;
          await erasing.commit();
        } finally {
          await writing.rollback();
          await erasing.rollback();
        }

        expect(await secretsLeft(expertId)).toBe(0);
      });

      it(`${writer} goes second: it waits, then is refused`, async () => {
        const expertId = await makeExpertWithWork();
        const erasing = await openTransaction(db);
        const writing = await openTransaction(db);
        try {
          await erase(erasing.tx, expertId);
          const attempt = (async () => {
            if (locked) await lockExpertForPersonalData(writing.tx, expertId);
            await write(writing.tx, expertId);
          })();
          attempt.catch(() => {});
          await untilBlocked(observer, writing.pid, erasing.pid);
          await erasing.commit();

          if (locked) {
            await expect(attempt).rejects.toBeInstanceOf(ExpertErasedError);
          } else {
            expect(await rejectionOf(attempt)).toEqual(ERASED);
          }
        } finally {
          await erasing.rollback();
          await writing.rollback();
        }

        expect(await secretsLeft(expertId)).toBe(0);
      });
    }
  });
}

describe('the guard cannot be raced around', () => {
  it('refuses a row that did not exist when erasure ran', async () => {
    const expertId = await makeExpertWithWork();
    const ops = await makeUser(observer, 'ops');
    const erasing = await openTransaction(db);
    const writing = await openTransaction(db);
    try {
      await erase(erasing.tx, expertId);
      // An insert meets no row lock: only the lock on the user can stop it.
      const insert = rejectionOf(
        writing.tx
          .insert(notes)
          .values({ expertId, authorUserId: ops.id, body: 'SECRET note' })
          .execute(),
      );
      insert.catch(() => {});
      await untilBlocked(observer, writing.pid, erasing.pid);
      await erasing.commit();

      expect(await insert).toEqual(ERASED);
    } finally {
      await erasing.rollback();
      await writing.rollback();
    }
  });

  it('makes erasure wait for an uncommitted insert, and clears it', async () => {
    const expertId = await makeExpertWithWork();
    const ops = await makeUser(observer, 'ops');
    const writing = await openTransaction(db);
    const erasing = await openTransaction(db);
    try {
      await writing.tx
        .insert(notes)
        .values({ expertId, authorUserId: ops.id, body: 'SECRET note' });
      const erasure = erase(erasing.tx, expertId);
      erasure.catch(() => {});
      await untilBlocked(observer, erasing.pid, writing.pid);
      await writing.commit();
      await erasure;
      await erasing.commit();
    } finally {
      await writing.rollback();
      await erasing.rollback();
    }

    const rows = await observer.select().from(notes).where(eq(notes.expertId, expertId));
    expect(rows.map((row) => row.body)).toEqual(['']);
  });

  it('fails a repeatable-read writer whose snapshot is older than the erasure', async () => {
    const expertId = await makeExpertWithWork();
    const ops = await makeUser(observer, 'ops');
    const viaGuard = await openTransaction(db, { isolationLevel: 'repeatable read' });
    const viaHelper = await openTransaction(db, { isolationLevel: 'repeatable read' });
    try {
      // A harmless change to the row first: the lock must look past it.
      await observer.update(users).set({ status: 'suspended' }).where(eq(users.id, expertId));
      await db.transaction((tx) => erase(tx, expertId));

      const guard = await rejectionOf(
        viaGuard.tx
          .insert(notes)
          .values({ expertId, authorUserId: ops.id, body: 'SECRET note' })
          .execute(),
      );
      const helper = await rejectionOf(lockExpertForPersonalData(viaHelper.tx, expertId));

      expect([guard.code, helper.code]).toEqual([
        SQLSTATE.serializationFailure,
        SQLSTATE.serializationFailure,
      ]);
    } finally {
      await viaGuard.rollback();
      await viaHelper.rollback();
    }
  });

  it('holds even when anonymized_at is set by hand, inside a savepoint, without a new email', async () => {
    const expertId = await makeExpertWithWork();
    const ops = await makeUser(observer, 'ops');
    const erasing = await openTransaction(db);
    const writing = await openTransaction(db);
    try {
      await lockExpertForPersonalData(erasing.tx, expertId);
      await erasing.tx.transaction((inner) =>
        inner.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, expertId)),
      );
      const insert = rejectionOf(
        writing.tx
          .insert(notes)
          .values({ expertId, authorUserId: ops.id, body: 'SECRET note' })
          .execute(),
      );
      insert.catch(() => {});
      await untilBlocked(observer, writing.pid, erasing.pid);
      await erasing.commit();

      expect(await insert).toEqual(ERASED);
    } finally {
      await erasing.rollback();
      await writing.rollback();
    }
  });

  it('lets the real erasure finish the job after anonymized_at was set by hand', async () => {
    const expert = await makeUser(observer, 'expert', 'SECRET name');
    const byHand = new Date('2026-01-01T00:00:00Z');
    await observer.update(users).set({ anonymizedAt: byHand }).where(eq(users.id, expert.id));

    await db.transaction((tx) => erase(tx, expert.id));

    const [row] = await observer.select().from(users).where(eq(users.id, expert.id));
    expect(row).toMatchObject({
      email: `erased-${expert.id}@erased.invalid`,
      fullName: 'Erased user',
      passwordHash: '!erased',
      anonymizedAt: byHand,
    });
  });

  it('refuses while the expert is still being created, so no row escapes the lock', async () => {
    const expertId = newId();
    const ops = await makeUser(observer, 'ops');
    const creating = await openTransaction(db);
    try {
      await creating.tx.insert(users).values({
        id: expertId,
        role: 'expert',
        email: `${expertId}@example.test`,
        passwordHash: 'x',
        fullName: 'Pending Person',
      });

      const rejection = await rejectionOf(
        observer.insert(notes).values({ expertId, authorUserId: ops.id, body: 'Note' }),
      );

      expect(rejection).toEqual({
        code: SQLSTATE.foreignKeyViolation,
        constraint: 'notes_expert_id_expert_profiles_user_id_fk',
      });
    } finally {
      await creating.rollback();
    }
  });

  it('a writer that forgets the lock can deadlock with erasure, and that loses nothing', async () => {
    const expertId = await makeExpertWithWork();
    const writing = await openTransaction(db);
    const erasing = await openTransaction(db);
    let outcomes: ('done' | Rejection)[];
    try {
      const outcome = async (
        transaction: typeof writing,
        work: Promise<unknown>,
      ): Promise<'done' | Rejection> => {
        try {
          await work;
          await transaction.commit();
          return 'done';
        } catch (error) {
          await transaction.rollback();
          return rejectionOf(Promise.reject(error));
        }
      };
      // Wrong order: the profile row first, the expert's lock second.
      await writing.tx
        .update(expertProfiles)
        .set({ poolStatus: 'paused' })
        .where(eq(expertProfiles.userId, expertId));
      const erasure = outcome(erasing, erase(erasing.tx, expertId));
      await untilBlocked(observer, erasing.pid, writing.pid);
      const write = outcome(
        writing,
        writing.tx
          .update(expertProfiles)
          .set({ legalName: 'SECRET name' })
          .where(eq(expertProfiles.userId, expertId))
          .execute(),
      );
      outcomes = await Promise.all([erasure, write]);
    } finally {
      await writing.rollback();
      await erasing.rollback();
    }

    expect(outcomes).toContain('done');
    expect(outcomes).toContainEqual({ code: SQLSTATE.deadlockDetected, constraint: null });
    // If erasure lost, it reported the failure; retrying it clears the data.
    if (outcomes[0] !== 'done') await db.transaction((tx) => erase(tx, expertId));
    expect(await secretsLeft(expertId)).toBe(0);
  });
});

describe('every table that holds personal data', () => {
  /** Rows that exist before the erasure, so updates have something to hit. */
  async function setUp() {
    const ops = await makeUser(observer, 'ops');
    const expertId = await makeExpertWithWork();
    const other = await makeUser(observer, 'expert');
    const project = await makeProject(observer, ops.id);
    const job = await makeJob(observer, ops.id, project.id);
    const application = await makeApplication(observer, expertId, job.id);
    const { template, version } = await makeContractTemplate(observer, ops.id);
    const contract = {
      expertId,
      templateId: template.id,
      templateVersionId: version.id,
    };
    const offer = {
      applicationId: application.id,
      rateMinor: 1,
      currency: 'GBP',
      createdBy: ops.id,
    };
    const fileId = newId();
    const file = {
      ownerUserId: expertId,
      kind: 'cv' as const,
      contentType: 'application/pdf',
      sizeBytes: 1,
    };
    await observer.insert(files).values({ ...file, id: fileId, storageKey: fileId });
    await observer.insert(contracts).values({ ...contract, status: 'sent' });
    await observer.insert(offers).values({ ...offer });
    await observer.insert(notes).values({ expertId, authorUserId: ops.id, body: 'Old note' });
    await observer
      .insert(projectAssignments)
      .values({ projectId: project.id, expertId, assignedBy: ops.id });
    await observer
      .insert(integritySignals)
      .values({ expertId: other.id, relatedExpertId: expertId, kind: 'duplicate_email' });
    await db.transaction((tx) => erase(tx, expertId));
    return { ops, expertId, other, project, application, contract, offer, file };
  }

  type Context = Awaited<ReturnType<typeof setUp>>;

  const refused: Record<string, (context: Context) => Promise<unknown>> = {
    'users (update)': ({ expertId }) =>
      observer.update(users).set({ fullName: 'Back' }).where(eq(users.id, expertId)),
    'users (email)': ({ expertId }) =>
      observer
        .update(users)
        .set({ email: `${expertId}@example.test` })
        .where(eq(users.id, expertId)),
    'users (un-erase)': ({ expertId }) =>
      observer.update(users).set({ anonymizedAt: null }).where(eq(users.id, expertId)),
    'sessions (insert)': ({ expertId }) =>
      observer.insert(sessions).values({
        userId: expertId,
        tokenHash: newId(),
        expiresAt: new Date(),
      }),
    'expert_profiles (tags)': ({ expertId }) =>
      observer
        .update(expertProfiles)
        .set({ skills: ['sql'] })
        .where(eq(expertProfiles.userId, expertId)),
    'expert_profiles (embedding)': ({ expertId }) =>
      observer
        .update(expertProfiles)
        .set({ embedding: Array.from({ length: 1024 }, () => 0.1) })
        .where(eq(expertProfiles.userId, expertId)),
    'files (insert)': ({ file }) => observer.insert(files).values({ ...file, storageKey: newId() }),
    'files (update)': ({ expertId }) =>
      observer
        .update(files)
        .set({ originalFilename: 'Jane_CV.pdf' })
        .where(eq(files.ownerUserId, expertId)),
    'contracts (insert)': ({ contract }) =>
      observer.insert(contracts).values({ ...contract, mergeData: { name: 'Jane' } }),
    'contracts (update)': ({ expertId }) =>
      observer
        .update(contracts)
        .set({ status: 'signed', signedAt: new Date(), signerName: 'Jane' })
        .where(eq(contracts.expertId, expertId)),
    'notes (insert)': ({ expertId, ops }) =>
      observer.insert(notes).values({ expertId, authorUserId: ops.id, body: 'Jane' }),
    'notes (update)': ({ expertId }) =>
      observer.update(notes).set({ body: 'Jane' }).where(eq(notes.expertId, expertId)),
    'assessment_attempts (responses)': ({ expertId }) =>
      observer
        .update(assessmentAttempts)
        .set({ responses: { a: 1 } })
        .where(eq(assessmentAttempts.expertId, expertId)),
    'identity_verifications (insert)': ({ expertId }) =>
      observer
        .insert(identityVerifications)
        .values({ expertId, provider: 'fake', providerReference: newId(), status: 'cancelled' }),
    'identity_verifications (update)': ({ expertId }) =>
      observer
        .update(identityVerifications)
        .set({ failureReason: 'Jane' })
        .where(eq(identityVerifications.expertId, expertId)),
    'integrity_signals (insert)': ({ expertId }) =>
      observer
        .insert(integritySignals)
        .values({ expertId, kind: 'duplicate_phone', evidence: { phone: '1' } }),
    'integrity_signals (as the related expert)': ({ expertId }) =>
      observer
        .update(integritySignals)
        .set({ evidence: { email: 'jane@example.test' } })
        .where(eq(integritySignals.relatedExpertId, expertId)),
    'applications (update)': ({ application }) =>
      observer
        .update(applications)
        .set({ declineReason: 'Jane' })
        .where(eq(applications.id, application.id)),
    'offers (insert)': ({ offer }) =>
      observer.insert(offers).values({ ...offer, status: 'withdrawn', message: 'Dear Jane' }),
    'offers (update)': ({ application }) =>
      observer
        .update(offers)
        .set({ message: 'Dear Jane' })
        .where(eq(offers.applicationId, application.id)),
    'project_assignments (update)': ({ expertId }) =>
      observer
        .update(projectAssignments)
        .set({ roleTitle: 'Jane' })
        .where(eq(projectAssignments.expertId, expertId)),
    'notifications (insert)': ({ expertId }) =>
      observer.insert(notifications).values({
        recipientUserId: expertId,
        type: 'offer.sent',
        channel: 'email',
        title: 'Dear Jane',
      }),
    "a row moved from another expert's record": async ({ expertId, other, ops }) => {
      const id = newId();
      await observer
        .insert(notes)
        .values({ id, expertId: other.id, authorUserId: ops.id, body: 'Jane' });
      await observer.update(notes).set({ expertId }).where(eq(notes.id, id));
    },
  };

  it('refuses to take personal data back after erasure', async () => {
    const context = await setUp();
    const results: Record<string, Rejection> = {};

    for (const [name, write] of Object.entries(refused)) {
      results[name] = await rejectionOf(write(context));
    }

    expect(results).toEqual(Object.fromEntries(Object.keys(refused).map((name) => [name, ERASED])));
  });

  it('still accepts non-personal updates, empty values and a second erasure', async () => {
    const { expertId, application, ops } = await setUp();

    await observer.update(users).set({ status: 'deactivated' }).where(eq(users.id, expertId));
    await observer
      .update(expertProfiles)
      .set({ poolStatus: 'blocked', phone: null, skills: [] })
      .where(eq(expertProfiles.userId, expertId));
    await observer
      .update(assessmentAttempts)
      .set({ status: 'graded', gradedAt: new Date(), finalScore: 80, passed: true, grading: null })
      .where(eq(assessmentAttempts.expertId, expertId));
    await observer
      .update(identityVerifications)
      .set({ status: 'cancelled', resultSummary: null })
      .where(eq(identityVerifications.expertId, expertId));
    await observer
      .update(files)
      .set({ purgedAt: new Date() })
      .where(eq(files.ownerUserId, expertId));
    await observer
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date() })
      .where(eq(contracts.expertId, expertId));
    await observer
      .update(applications)
      .set({
        status: 'declined',
        submittedAt: new Date(),
        decidedAt: new Date(),
        decidedBy: ops.id,
      })
      .where(eq(applications.id, application.id));
    await observer
      .update(integritySignals)
      .set({ status: 'dismissed', resolvedAt: new Date() })
      .where(eq(integritySignals.relatedExpertId, expertId));
    const [before] = await observer.select().from(users).where(eq(users.id, expertId));
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, expertId, { actorUserId: null, keepSignedContracts: false }),
    );
    const [after] = await observer.select().from(users).where(eq(users.id, expertId));

    expect(after?.anonymizedAt).toEqual(before?.anonymizedAt);
  });
});

describe('two erasures that share integrity signals', () => {
  // A regression check: it also passed before the rows were locked in id order,
  // because Postgres happened to visit them in the same order both times.
  it('take turns and clear the evidence, whichever side of the pair each is on', async () => {
    const first = await makeUser(observer, 'expert');
    const second = await makeUser(observer, 'expert');
    for (const kind of ['duplicate_email', 'duplicate_phone', 'duplicate_cv']) {
      await observer.insert(integritySignals).values([
        { expertId: first.id, relatedExpertId: second.id, kind, evidence: { kind } },
        { expertId: second.id, relatedExpertId: first.id, kind, evidence: { kind } },
      ]);
    }

    const one = await openTransaction(db);
    const two = await openTransaction(db);
    try {
      await erase(one.tx, first.id);
      const late = erase(two.tx, second.id);
      late.catch(() => {});
      await untilBlocked(observer, two.pid, one.pid);
      await one.commit();
      await late;
      await two.commit();
    } finally {
      await one.rollback();
      await two.rollback();
    }

    const rows = await observer
      .select({ evidence: integritySignals.evidence })
      .from(integritySignals)
      .where(eq(integritySignals.expertId, first.id));
    expect(rows.map((row) => row.evidence)).toEqual([{}, {}, {}]);
  });
});

describe('lockExpertForPersonalData', () => {
  it('makes a second caller wait until the first transaction ends', async () => {
    const expert = await makeUser(observer, 'expert');
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    try {
      await lockExpertForPersonalData(first.tx, expert.id);
      const waiting = lockExpertForPersonalData(second.tx, expert.id);
      await untilBlocked(observer, second.pid, first.pid);
      await first.commit();
      await waiting;
    } finally {
      await first.rollback();
      await second.rollback();
    }
  });

  it('names the erased expert in its error, and refuses an id that is not an expert', async () => {
    const expert = await makeUser(observer, 'expert');
    const ops = await makeUser(observer, 'ops');
    await db.transaction((tx) => erase(tx, expert.id));
    const lock = (id: string) => db.transaction((tx) => lockExpertForPersonalData(tx, id));

    await expect(lock(expert.id)).rejects.toMatchObject({
      name: 'ExpertErasedError',
      expertId: expert.id,
    });
    await expect(lock(ops.id)).rejects.toThrow(/No expert/);
    await expect(lock(newId())).rejects.toThrow(/No expert/);
  });

  it('locks several experts in one order, so opposite argument orders cannot deadlock', async () => {
    const ids = [
      (await makeUser(observer, 'expert')).id,
      (await makeUser(observer, 'expert')).id,
    ].sort() as [string, string];
    const gate = await openTransaction(db);
    const first = await openTransaction(db);
    const second = await openTransaction(db);
    try {
      // With the lowest id locked, a caller that starts anywhere else would
      // already hold the other one.
      await lockExpertForPersonalData(gate.tx, ids[0]);
      const one = lockExpertsForPersonalData(first.tx, [ids[0], ids[1]]);
      await untilBlocked(observer, first.pid, gate.pid);
      const two = lockExpertsForPersonalData(second.tx, [ids[1], ids[0], ids[1]]);
      await untilBlocked(observer, second.pid, gate.pid, first.pid);
      // Neither of them holds the higher id, so this does not wait.
      await lockExpertForPersonalData(gate.tx, ids[1]);
      await gate.commit();
      const winner = await Promise.race([one.then(() => first), two.then(() => second)]);
      await winner.commit();
      await Promise.all([one, two]);
    } finally {
      await gate.rollback();
      await first.rollback();
      await second.rollback();
    }
  });

  it('refuses a plain Db at compile time and at run time', async () => {
    const expert = await makeUser(observer, 'expert');

    // @ts-expect-error a lock taken outside a transaction is released at once
    await expect(lockExpertForPersonalData(db, expert.id)).rejects.toThrow(/transaction/);
    await expect(
      // @ts-expect-error erasure must be all or nothing
      eraseExpertPersonalData(db, expert.id, { actorUserId: null }),
    ).rejects.toThrow(/transaction/);
    const [row] = await observer.select().from(users).where(eq(users.id, expert.id));
    expect(row?.anonymizedAt).toBeNull();
  });

  it('refuses to erase outside read committed, where an old snapshot would miss rows', async () => {
    const expert = await makeUser(observer, 'expert');

    for (const isolationLevel of ['repeatable read', 'serializable'] as const) {
      await expect(
        db.transaction((tx) => erase(tx, expert.id), { isolationLevel }),
      ).rejects.toThrow(/READ COMMITTED/);
    }
    const byHand = await rejectionOf(
      db.transaction(
        (tx) => tx.update(users).set({ anonymizedAt: new Date() }).where(eq(users.id, expert.id)),
        { isolationLevel: 'repeatable read' },
      ),
    );

    expect(byHand).toEqual({
      code: SQLSTATE.invalidTransactionState,
      constraint: 'users_erasure_read_committed',
    });
  });

  it('rolls everything back when a later step in the same transaction fails', async () => {
    const expertId = await makeExpertWithWork();

    await expect(
      db.transaction(async (tx) => {
        await erase(tx, expertId);
        throw new Error('feature table erasure failed');
      }),
    ).rejects.toThrow('feature table erasure failed');

    expect(await secretsLeft(expertId)).toBe(1);
  });
});
