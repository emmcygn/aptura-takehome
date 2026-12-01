import { and, eq, isNull, sql } from 'drizzle-orm';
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
import { openTransaction, settledOrBlocked, untilBlocked } from './testing/concurrency.js';
import {
  SQLSTATE,
  makeApplication,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeProject,
  makeUser,
  rejectionOf,
  rejectionOrSuccess,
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
    return { ops, expertId, other, project, application, contract, offer, file, fileId };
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
    'applications (submit with a CV)': ({ application, fileId }) =>
      observer
        .update(applications)
        .set({ status: 'submitted', submittedAt: new Date(), cvFileId: fileId })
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

  it('characterizes rejection of personal data writes after erasure', async () => {
    const context = await setUp();
    const results: Record<string, Rejection> = {};

    for (const [name, write] of Object.entries(refused)) {
      results[name] = await rejectionOf(write(context));
    }

    expect(results).toEqual({
      ...Object.fromEntries(Object.keys(refused).map((name) => [name, ERASED])),
      'files (update)': { code: '23001', constraint: 'files_deleted_immutable' },
    });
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
      .where(and(eq(files.ownerUserId, expertId), isNull(files.purgedAt)));
    await observer
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date() })
      .where(eq(contracts.expertId, expertId));
    const [declined] = await observer
      .update(applications)
      .set({
        status: 'declined',
        submittedAt: new Date(),
        decidedAt: new Date(),
        decidedBy: ops.id,
      })
      .where(eq(applications.id, application.id))
      .returning({ submittedAt: applications.submittedAt, cvFileId: applications.cvFileId });
    expect(declined).toEqual({ submittedAt: expect.any(Date), cvFileId: null });
    await observer
      .update(integritySignals)
      .set({ status: 'dismissed', resolvedAt: new Date() })
      .where(eq(integritySignals.relatedExpertId, expertId));
    const [before] = await observer.select().from(users).where(eq(users.id, expertId));
    await db.transaction((tx) =>
      eraseExpertPersonalData(tx, expertId, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [],
      }),
    );
    const [after] = await observer.select().from(users).where(eq(users.id, expertId));

    expect(after?.anonymizedAt).toEqual(before?.anonymizedAt);
  });
});

describe('indirect user locks', () => {
  it('retries an offer if its application changes expert while its original user is locked', async () => {
    const from = await makeUser(observer, 'expert');
    const to = await makeUser(observer, 'expert');
    const ops = await makeUser(observer, 'ops');
    const project = await makeProject(observer, ops.id);
    const job = await makeJob(observer, ops.id, project.id);
    const application = await makeApplication(observer, from.id, job.id);
    const offer = {
      id: newId(),
      applicationId: application.id,
      rateMinor: 1,
      currency: 'GBP',
      createdBy: ops.id,
      message: 'Test offer',
    };
    const moving = await openTransaction(db);
    const writing = await openTransaction(db);
    try {
      await lockExpertsForPersonalData(moving.tx, [from.id, to.id]);
      await moving.tx
        .update(applications)
        .set({ expertId: to.id })
        .where(eq(applications.id, application.id));
      const write = rejectionOf(writing.tx.insert(offers).values(offer).execute());
      write.catch(() => {});
      await untilBlocked(observer, writing.pid, moving.pid);
      await moving.commit();
      expect(await write).toEqual({ code: '40001', constraint: null });
      expect(await observer.$count(offers, eq(offers.id, offer.id))).toBe(0);
      await observer.transaction(async (tx) => {
        await lockExpertsForPersonalData(tx, [to.id], [ops.id]);
        await tx.insert(offers).values(offer);
      });
      expect(await observer.$count(offers, eq(offers.id, offer.id))).toBe(1);
    } finally {
      await moving.rollback();
      await writing.rollback();
    }
  }, 25_000);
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

describe('signing and erasure', () => {
  async function signingFixture() {
    const { id: opsId } = await makeUser(observer, 'ops');
    const { id: expertId } = await makeUser(observer, 'expert');
    const { template, version } = await makeContractTemplate(observer, opsId);
    const contract = {
      id: newId(),
      expertId,
      templateId: template.id,
      templateVersionId: version.id,
    };
    const file = {
      id: newId(),
      ownerUserId: expertId,
      kind: 'contract' as const,
      storageKey: newId(),
      contentType: 'application/pdf',
      sizeBytes: 1,
    };
    await observer.insert(files).values(file);
    const evidence = {
      status: 'signed' as const,
      signedAt: new Date(),
      signedFileId: file.id,
    };
    const read = async () => ({
      contract: (await observer.select().from(contracts).where(eq(contracts.id, contract.id)))[0],
      file: (await observer.select().from(files).where(eq(files.id, file.id)))[0],
    });
    return { contract, file, evidence, read, opsId };
  }

  for (const mode of ['insert', 'update'] as const) {
    for (const stage of [
      'commits before erasure can proceed',
      'before contract scrub',
      'after contract scrub',
      'after file selection',
    ] as const) {
      it(`${mode} signing ${stage}`, async () => {
        const { contract, file, evidence, read, opsId } = await signingFixture();
        const noteId = newId();
        if (stage === 'after file selection') {
          await observer.insert(notes).values({
            id: noteId,
            expertId: contract.expertId,
            authorUserId: opsId,
            body: 'Test note',
          });
        }
        if (mode === 'update') await observer.insert(contracts).values(contract);
        if (stage === 'after contract scrub') {
          // A statement trigger runs after the scrub even if the fixture has no
          // contract rows yet. A file lock would gate at a different stage on older code.
          await observer.execute(sql`
            CREATE FUNCTION public.pause_after_contract_scrub() RETURNS trigger
            LANGUAGE plpgsql AS $$
            BEGIN
              IF current_setting('aptura.test_pause_contract_scrub', true) = 'on' THEN
                PERFORM pg_advisory_xact_lock(82020);
              END IF;
              RETURN NULL;
            END
            $$
          `);
          await observer.execute(sql`
            CREATE TRIGGER pause_after_contract_scrub AFTER UPDATE ON public.contracts
            FOR EACH STATEMENT EXECUTE FUNCTION public.pause_after_contract_scrub()
          `);
        }
        const sign = (tx: Tx) =>
          mode === 'insert'
            ? tx
                .insert(contracts)
                .values({ ...contract, ...evidence })
                .execute()
            : tx.update(contracts).set(evidence).where(eq(contracts.id, contract.id)).execute();
        const signing = await openTransaction(db);
        const erasing = await openTransaction(db);
        const gate = await openTransaction(db);
        try {
          if (stage === 'commits before erasure can proceed') {
            await sign(signing.tx);
            const removal = erase(erasing.tx, contract.expertId);
            removal.catch(() => {});
            await settledOrBlocked(removal, observer, erasing.pid, signing.pid);
            await signing.commit();
            const result = await removal;
            await erasing.commit();
            expect.soft(result.storageKeys).toEqual([]);
            expect(await read()).toMatchObject({
              contract: evidence,
              file: { deletedAt: null, purgedAt: null },
            });
            return;
          }

          if (stage === 'before contract scrub') {
            await gate.tx.execute(sql`
              SELECT 1 FROM expert_profiles WHERE user_id = ${contract.expertId} FOR NO KEY UPDATE
            `);
          } else if (stage === 'after contract scrub') {
            await gate.tx.execute(sql`SELECT pg_advisory_xact_lock(82020)`);
            await erasing.tx.execute(sql`SET LOCAL aptura.test_pause_contract_scrub = 'on'`);
          } else {
            await gate.tx.execute(sql`SELECT 1 FROM notes WHERE id = ${noteId} FOR UPDATE`);
          }
          const removal = erase(erasing.tx, contract.expertId);
          removal.catch(() => {});
          await settledOrBlocked(removal, observer, erasing.pid, gate.pid);
          const attempt = rejectionOrSuccess(
            (async () => {
              if (mode === 'update' && stage === 'before contract scrub') {
                // Take the user lock before the UPDATE can lock its contract row.
                await signing.tx.execute(sql`
                  SELECT 1 FROM users WHERE id = ${contract.expertId} FOR KEY SHARE
                `);
              }
              await sign(signing.tx);
            })(),
          );
          attempt.catch(() => {});
          await settledOrBlocked(attempt, observer, signing.pid, erasing.pid);
          await gate.commit();
          const result = await removal;
          await erasing.commit();
          const outcome = await attempt;
          if (outcome === 'succeeded') await signing.commit();
          else await signing.rollback();
          const final = await read();
          expect.soft(outcome).toEqual(ERASED);
          expect.soft(result.storageKeys).toEqual([file.storageKey]);
          if (mode === 'insert') expect.soft(final.contract).toBeUndefined();
          else expect.soft(final.contract).toMatchObject({ status: 'draft', signedFileId: null });
          expect(final.file).toMatchObject({ deletedAt: expect.any(Date), purgedAt: null });
        } finally {
          await gate.rollback();
          await signing.rollback();
          await erasing.rollback();
          if (stage === 'after contract scrub') {
            await observer.execute(
              sql`DROP TRIGGER pause_after_contract_scrub ON public.contracts`,
            );
            await observer.execute(sql`DROP FUNCTION public.pause_after_contract_scrub()`);
          }
        }
      }, 25_000);
    }
  }

  it.each([
    { mode: 'insert', guard: 'enabled', release: false },
    { mode: 'insert', guard: 'enabled', release: true },
    { mode: 'insert', guard: 'disabled', release: false },
    { mode: 'insert', guard: 'disabled', release: true },
    { mode: 'update', guard: 'enabled', release: false },
    { mode: 'update', guard: 'enabled', release: true },
    { mode: 'update', guard: 'disabled', release: false },
    { mode: 'update', guard: 'disabled', release: true },
  ] as const)(
    'protects a shared PDF from a late $mode (guard $guard, release $release)',
    async ({ mode, guard, release }) => {
      const { contract, file, evidence, read } = await signingFixture();
      const approved = { ...contract, id: newId(), ...evidence, signerName: 'Approved signer' };
      await observer.insert(contracts).values(approved);

      const guardTrigger = sql.identifier(`contracts_refuse_after_erasure_${mode}`);
      if (guard === 'disabled') {
        await observer.execute(sql`ALTER TABLE contracts DISABLE TRIGGER ${guardTrigger}`);
      }
      const gate = await openTransaction(db);
      const signing = guard === 'disabled' ? gate : await openTransaction(db);
      const erasing = await openTransaction(db);
      const remove = (tx: Tx) =>
        eraseExpertPersonalData(
          tx,
          contract.expertId,
          release
            ? {
                actorUserId: null,
                keepSignedContracts: false as const,
                approvedSignedContractIds: [approved.id],
              }
            : { actorUserId: null },
        );
      try {
        await gate.tx.execute(sql`SELECT 1 FROM files WHERE id = ${file.id} FOR UPDATE`);
        const removal = remove(erasing.tx);
        await settledOrBlocked(removal, observer, erasing.pid, gate.pid);

        // An unsigned draft can be created after the contract scrub. The
        // update variant signs that new draft, whose row erasure never locked.
        if (mode === 'update') await signing.tx.insert(contracts).values(contract);
        const signed = { ...evidence, signerName: 'Late signer' };
        const attempt = rejectionOrSuccess(
          mode === 'insert'
            ? signing.tx
                .insert(contracts)
                .values({ ...contract, ...signed })
                .execute()
            : signing.tx
                .update(contracts)
                .set(signed)
                .where(eq(contracts.id, contract.id))
                .execute(),
        );
        if (guard === 'enabled') {
          await settledOrBlocked(attempt, observer, signing.pid, erasing.pid);
          await gate.commit();
        } else {
          expect(await attempt).toBe('succeeded');
          await signing.commit();
        }

        const result = await removal;
        await erasing.commit();
        expect(await attempt).toEqual(guard === 'enabled' ? ERASED : 'succeeded');
        await signing.rollback();

        const [cleared] = await observer
          .select()
          .from(contracts)
          .where(eq(contracts.id, approved.id));
        expect(cleared?.signerName).toBe(release ? null : approved.signerName);
        const queued = guard === 'enabled' && release;
        expect(result.storageKeys).toEqual(queued ? [file.storageKey] : []);
        expect(await read()).toMatchObject({
          contract: guard === 'enabled' ? undefined : signed,
          file: { deletedAt: queued ? expect.any(Date) : null, purgedAt: null },
        });
        // Re-running the job with the original approval must preserve the late hold.
        expect((await db.transaction(remove)).storageKeys).toEqual(result.storageKeys);
      } finally {
        await gate.rollback();
        await signing.rollback();
        await erasing.rollback();
        if (guard === 'disabled') {
          await observer.execute(sql`ALTER TABLE contracts ENABLE TRIGGER ${guardTrigger}`);
        }
      }
    },
    30_000,
  );

  it.each([false, true])(
    'retires a shared PDF after separate releases (reverse: %s)',
    async (reverse) => {
      const { contract, file, evidence, read } = await signingFixture();
      const first = { ...contract, ...evidence, signerName: 'First signer' };
      const second = { ...first, id: newId(), signerName: 'Second signer' };
      await observer.insert(contracts).values([first, second]);
      const [a, b] = reverse ? [second, first] : [first, second];
      const release = (id: string) =>
        db.transaction((tx) =>
          eraseExpertPersonalData(tx, contract.expertId, {
            actorUserId: null,
            keepSignedContracts: false,
            approvedSignedContractIds: [id],
          }),
        );
      expect((await release(a.id)).storageKeys).toEqual([]);
      expect((await read()).file?.deletedAt).toBeNull();
      expect((await release(b.id)).storageKeys).toEqual([file.storageKey]);
      expect((await read()).file).toMatchObject({ deletedAt: expect.any(Date), purgedAt: null });
      const saved = () =>
        observer.execute<{ id: string; released: string | null; signer: string | null }>(sql`
      SELECT c.id, to_jsonb(c)->>'hold_released_at' AS released, c.signer_name AS signer
      FROM contracts AS c WHERE c.expert_id = ${contract.expertId} ORDER BY c.id
    `);
      const released = await saved();
      expect(released).toEqual(
        [first.id, second.id].sort().map((id) => ({
          id,
          released: expect.any(String),
          signer: null,
        })),
      );
      expect((await db.transaction((tx) => erase(tx, contract.expertId))).storageKeys).toEqual([
        file.storageKey,
      ]);
      expect((await release(b.id)).storageKeys).toEqual([file.storageKey]);
      expect(await saved()).toEqual(released);
    },
  );

  const HELD_FILE = { code: '23001', constraint: 'files_signed_pdf_held' };
  for (const mode of ['insert', 'update'] as const) {
    for (const guard of ['enabled', 'disabled'] as const) {
      it.each(['signing', 'retirement'] as const)(
        `serializes direct retirement with ${mode} signing (guard ${guard}, %s first)`,
        async (first) => {
          const { contract, file, evidence, read } = await signingFixture();
          if (mode === 'update') await observer.insert(contracts).values(contract);
          const trigger = sql.identifier(`contracts_refuse_after_erasure_${mode}`);
          if (guard === 'disabled') {
            await observer.execute(sql`ALTER TABLE contracts DISABLE TRIGGER ${trigger}`);
          }
          const signing = await openTransaction(db);
          const retiring = await openTransaction(db);
          const sign = () =>
            mode === 'insert'
              ? signing.tx
                  .insert(contracts)
                  .values({ ...contract, ...evidence })
                  .execute()
              : signing.tx
                  .update(contracts)
                  .set(evidence)
                  .where(eq(contracts.id, contract.id))
                  .execute();
          const retire = () =>
            retiring.tx
              .update(files)
              .set({ deletedAt: new Date() })
              .where(eq(files.id, file.id))
              .execute();
          try {
            if (first === 'signing') {
              await sign();
              const attempt = rejectionOrSuccess(retire());
              await settledOrBlocked(attempt, observer, retiring.pid, signing.pid);
              await signing.commit();
              const outcome = await attempt;
              if (outcome === 'succeeded') await retiring.commit();
              else await retiring.rollback();
              expect(await read()).toMatchObject({
                contract: evidence,
                file: { deletedAt: null, purgedAt: null },
              });
              expect(outcome).toEqual(HELD_FILE);
              expect(
                (await db.transaction((tx) => erase(tx, contract.expertId))).storageKeys,
              ).toEqual([]);
            } else {
              await retire();
              const attempt = rejectionOrSuccess(sign());
              await settledOrBlocked(attempt, observer, signing.pid, retiring.pid);
              await retiring.commit();
              const outcome = await attempt;
              if (outcome === 'succeeded') await signing.commit();
              else await signing.rollback();
              const final = await read();
              if (mode === 'insert') expect(final.contract).toBeUndefined();
              else expect(final.contract).toMatchObject({ signedAt: null, signedFileId: null });
              expect(final.file).toMatchObject({ deletedAt: expect.any(Date), purgedAt: null });
              expect(outcome).toEqual({
                code: '23001',
                constraint: 'contracts_signed_file_available',
              });
              expect(
                (await db.transaction((tx) => erase(tx, contract.expertId))).storageKeys,
              ).toEqual([file.storageKey]);
            }
          } finally {
            await signing.rollback();
            await retiring.rollback();
            if (guard === 'disabled') {
              await observer.execute(sql`ALTER TABLE contracts ENABLE TRIGGER ${trigger}`);
            }
          }
        },
        25_000,
      );
    }
  }

  it('refuses retirement with an older snapshot taken before the signature', async () => {
    const { contract, file, evidence, read } = await signingFixture();
    const retiring = await openTransaction(db, { isolationLevel: 'repeatable read' });
    try {
      await observer.insert(contracts).values({ ...contract, ...evidence });
      const outcome = await rejectionOrSuccess(
        retiring.tx
          .update(files)
          .set({ deletedAt: new Date() })
          .where(eq(files.id, file.id))
          .execute(),
      );
      if (outcome === 'succeeded') await retiring.commit();
      else await retiring.rollback();
      expect(await read()).toMatchObject({
        contract: evidence,
        file: { deletedAt: null, purgedAt: null },
      });
      expect(outcome).toEqual({ code: '25000', constraint: 'files_hold_read_committed' });
    } finally {
      await retiring.rollback();
    }
  });

  it('keeps a hold added after rollback when the whole release transaction is retried', async () => {
    const { contract, file, evidence, read } = await signingFixture();
    const approved = { ...contract, id: newId(), ...evidence };
    await observer.insert(contracts).values(approved);
    const release = (tx: Tx) =>
      eraseExpertPersonalData(tx, contract.expertId, {
        actorUserId: null,
        keepSignedContracts: false,
        approvedSignedContractIds: [approved.id],
      });
    const rollback = new Error('retry whole transaction');
    await expect(
      db.transaction(async (tx) => {
        expect((await release(tx)).storageKeys).toEqual([file.storageKey]);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    const [restored] = await observer.select().from(contracts).where(eq(contracts.id, approved.id));
    expect(restored?.holdReleasedAt ?? null).toBeNull();
    expect((await read()).file?.deletedAt).toBeNull();
    await observer
      .insert(contracts)
      .values({ ...contract, ...evidence, signerName: 'Late signer' });
    expect((await db.transaction(release)).storageKeys).toEqual([]);
    expect(await read()).toMatchObject({
      contract: { ...evidence, signerName: 'Late signer' },
      file: { deletedAt: null, purgedAt: null },
    });
  });

  it('checks the tombstone after waiting for file retirement with the signing guard disabled', async () => {
    const { contract, file, evidence, read } = await signingFixture();
    await observer.execute(sql`
      ALTER TABLE contracts DISABLE TRIGGER contracts_refuse_after_erasure_insert
    `);
    const erasing = await openTransaction(db);
    const signing = await openTransaction(db);
    try {
      expect((await erase(erasing.tx, contract.expertId)).storageKeys).toEqual([file.storageKey]);
      const attempt = rejectionOrSuccess(
        signing.tx
          .insert(contracts)
          .values({ ...contract, ...evidence })
          .execute(),
      );
      attempt.catch(() => {});
      await settledOrBlocked(attempt, observer, signing.pid, erasing.pid);
      await erasing.commit();
      expect(await attempt).toEqual({
        code: '23001',
        constraint: 'contracts_signed_file_available',
      });
      const final = await read();
      expect(final.contract).toBeUndefined();
      expect(final.file).toMatchObject({ deletedAt: expect.any(Date), purgedAt: null });
    } finally {
      await erasing.rollback();
      await signing.rollback();
      await observer.execute(sql`
        ALTER TABLE contracts ENABLE TRIGGER contracts_refuse_after_erasure_insert
      `);
    }
  }, 25_000);

  it('rejects a new PDF link to a tombstone and retries pending deletions after hold release', async () => {
    const { contract, file, evidence, read } = await signingFixture();
    const tombstone = { ...file, id: newId(), storageKey: newId() };
    await observer.insert(files).values(tombstone);
    await observer.update(files).set({ deletedAt: new Date() }).where(eq(files.id, tombstone.id));
    expect(
      await rejectionOf(
        observer.insert(contracts).values({ ...contract, ...evidence, signedFileId: tombstone.id }),
      ),
    ).toEqual({ code: '23001', constraint: 'contracts_signed_file_available' });
    await observer
      .insert(contracts)
      .values({ ...contract, ...evidence, signerName: 'Test signer' });

    const remove = (keepSignedContracts: boolean) =>
      db.transaction((tx) =>
        eraseExpertPersonalData(
          tx,
          contract.expertId,
          keepSignedContracts
            ? { actorUserId: null }
            : {
                actorUserId: null,
                keepSignedContracts: false as const,
                approvedSignedContractIds: [contract.id],
              },
        ),
      );
    expect((await remove(true)).storageKeys).toEqual([tombstone.storageKey]);
    await observer
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date() })
      .where(eq(contracts.id, contract.id));
    for (let i = 0; i < 2; i++) {
      expect((await remove(false)).storageKeys.sort()).toEqual(
        [file.storageKey, tombstone.storageKey].sort(),
      );
    }
    await observer
      .update(files)
      .set({ purgedAt: new Date() })
      .where(and(eq(files.id, file.id), isNull(files.purgedAt)));
    expect((await remove(false)).storageKeys).toEqual([tombstone.storageKey]);
    expect(await read()).toMatchObject({
      contract: { status: 'voided', signedFileId: file.id, signerName: null, voidReason: null },
      file: { deletedAt: expect.any(Date), purgedAt: expect.any(Date) },
    });
  });

  it('rejects evidence fields individually and refuses a reason when voiding after erasure', async () => {
    const { contract, file, evidence } = await signingFixture();
    const held = { ...contract, ...evidence };
    await observer.insert(contracts).values(held);
    // Only one contract per expert, template and application may be open.
    const draft = { ...contract, id: newId() };
    await observer.insert(contracts).values(draft);
    await db.transaction((tx) => erase(tx, contract.expertId));
    const fieldsToCheck = [
      { signedAt: new Date() },
      { signedFileId: file.id },
      { signedSha256: 'a'.repeat(64) },
      { esignProvider: 'fake', esignReference: newId() },
    ];
    for (const fields of fieldsToCheck) {
      expect
        .soft(
          await rejectionOrSuccess(
            observer.update(contracts).set(fields).where(eq(contracts.id, draft.id)).execute(),
          ),
        )
        .toEqual(ERASED);
    }
    const voiding = { status: 'voided' as const, voidedAt: new Date() };
    const updateHeld = (values: Partial<typeof contracts.$inferInsert>) =>
      observer.update(contracts).set(values).where(eq(contracts.id, held.id));
    const reason = await rejectionOrSuccess(
      updateHeld({ ...voiding, voidReason: 'Test reason' }).execute(),
    );
    expect.soft(reason).toEqual(ERASED);
    if (reason !== 'succeeded') await updateHeld(voiding);
    const [row] = await observer.select().from(contracts).where(eq(contracts.id, held.id));
    expect(row).toMatchObject({ status: 'voided', signedFileId: file.id, voidReason: null });
  });

  it('uses the locked UUID spelling for initial and repeated erasure', async () => {
    // A fixed letter guarantees the two UUID spellings differ.
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await observer.insert(users).values({
      id,
      role: 'expert',
      fullName: 'Test Person',
      email: 'uuid-case@example.test',
      passwordHash: 'test-hash',
    });
    for (const input of [id.toUpperCase(), id, id.toUpperCase()]) {
      expect((await db.transaction((tx) => erase(tx, input))).storageKeys).toEqual([]);
      const [row] = await observer.select().from(users).where(eq(users.id, id));
      expect(row?.email).toBe(`erased-${id}@erased.invalid`);
    }
  });
});

describe('CV availability', () => {
  async function cvFixture() {
    const { id: expertId } = await makeUser(observer, 'expert');
    const file = {
      id: newId(),
      ownerUserId: expertId,
      kind: 'cv' as const,
      storageKey: newId(),
      contentType: 'application/pdf',
      sizeBytes: 1,
    };
    await observer.insert(files).values(file);
    return { expertId, file, profile: eq(expertProfiles.userId, expertId) };
  }

  it('rejects a new CV link after waiting for file retirement', async () => {
    const { file, profile } = await cvFixture();
    const retiring = await openTransaction(db);
    const attaching = await openTransaction(db);
    try {
      await retiring.tx.update(files).set({ deletedAt: new Date() }).where(eq(files.id, file.id));
      const attempt = rejectionOrSuccess(
        attaching.tx.update(expertProfiles).set({ cvFileId: file.id }).where(profile).execute(),
      );
      await settledOrBlocked(attempt, observer, attaching.pid, retiring.pid);
      await retiring.commit();
      const outcome = await attempt;
      if (outcome === 'succeeded') await attaching.commit();
      else await attaching.rollback();
      const [final] = await observer.select().from(expertProfiles).where(profile);
      expect(final?.cvFileId).toBeNull();
      expect(outcome).toEqual({ code: '23001', constraint: 'expert_profiles_cv_file_available' });
    } finally {
      await retiring.rollback();
      await attaching.rollback();
    }
  }, 25_000);

  it('allows an unchanged CV or a clear, and rejects a purged file on profile insert', async () => {
    const { expertId, file, profile } = await cvFixture();
    await observer.update(expertProfiles).set({ cvFileId: file.id }).where(profile);
    const where = eq(files.id, file.id);
    const deletedAt = new Date();
    await observer.update(files).set({ deletedAt }).where(where);
    await observer.update(files).set({ purgedAt: new Date() }).where(where);
    await observer
      .update(expertProfiles)
      .set({ cvFileId: file.id, headline: 'Updated' })
      .where(profile);
    const replacement = { ...file, id: newId(), storageKey: newId() };
    await observer.insert(files).values(replacement);
    await observer.update(expertProfiles).set({ cvFileId: replacement.id }).where(profile);
    expect
      .soft(
        await rejectionOrSuccess(
          observer.update(expertProfiles).set({ cvFileId: file.id }).where(profile).execute(),
        ),
      )
      .toEqual({ code: '23001', constraint: 'expert_profiles_cv_file_available' });
    const [retained] = await observer.select().from(expertProfiles).where(profile);
    expect.soft(retained?.cvFileId).toBe(replacement.id);
    await observer.update(expertProfiles).set({ cvFileId: null }).where(profile);
    await observer.delete(expertProfiles).where(profile);
    expect(
      await rejectionOrSuccess(
        observer.insert(expertProfiles).values({ userId: expertId, cvFileId: file.id }).execute(),
      ),
    ).toEqual({ code: '23001', constraint: 'expert_profiles_cv_file_available' });
    expect(await observer.$count(expertProfiles, profile)).toBe(0);
  });
});
