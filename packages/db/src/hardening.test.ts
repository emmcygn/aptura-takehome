import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import {
  applicationSteps,
  applications,
  assessmentAttempts,
  assessmentVersions,
  contractTemplateVersions,
  contractTemplates,
  contracts,
  events,
  expertProfiles,
  jobSteps,
  jobs,
  projectAssignments,
  projects,
} from './schema/index.js';
import {
  SQLSTATE,
  makeApplication,
  makeApplicationStep,
  makeAssessment,
  makeContractTemplate,
  makeJob,
  makeJobStep,
  makeProject,
  makeUser,
  rejectionOf,
  sqlStateOf,
} from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv } from './testing/index.js';

/*
 * Rules added by the independent review. Each test names a way the data could
 * go wrong that the first version of the schema allowed.
 */

let db: Db;

beforeAll(() => {
  db = createDb(inject('databaseUrl'), { max: 4 });
});

afterAll(async () => {
  await db.$client.end();
});

async function recordEvent(expertId: string, occurredAt?: Date) {
  const id = newId();
  await db.insert(events).values({
    id,
    occurredAt,
    actorUserId: expertId,
    actorRole: 'expert',
    type: 'application.submitted',
    subjectType: 'application',
    subjectId: newId(),
    expertId,
  });
  return id;
}

describe('events stay append-only on every path', () => {
  it('rejects DELETE and UPDATE even with session_replication_role = replica', async () => {
    const expert = await makeUser(db, 'expert');
    const eventId = await recordEvent(expert.id);

    const states = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      const removed = await sqlStateOf(
        tx.transaction((inner) => inner.execute(sql`DELETE FROM events WHERE id = ${eventId}`)),
      );
      const changed = await sqlStateOf(
        tx.transaction((inner) =>
          inner.execute(sql`UPDATE events SET type = 'x.y' WHERE id = ${eventId}`),
        ),
      );
      return [removed, changed];
    });

    expect(states).toEqual([SQLSTATE.restrictViolation, SQLSTATE.restrictViolation]);
  });

  it('rejects TRUNCATE that reaches events through another table, in every replication mode', async () => {
    // TRUNCATE locks every table it reaches, so it gets a database of its own.
    const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    const isolated = createDb(database.url, { max: 1 });
    try {
      const expert = await makeUser(isolated, 'expert');
      await isolated.insert(events).values({
        actorRole: 'system',
        type: 'user.registered',
        subjectType: 'user',
        subjectId: expert.id,
        expertId: expert.id,
      });

      const cascaded = await sqlStateOf(isolated.execute(sql`TRUNCATE users CASCADE`));
      const asReplica = await sqlStateOf(
        isolated.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL session_replication_role = replica`);
          await tx.execute(sql`TRUNCATE events CASCADE`);
        }),
      );
      const [row] = await isolated.execute<{ total: number }>(
        sql`SELECT count(*)::int AS total FROM events`,
      );

      expect([cascaded, asReplica]).toEqual([
        SQLSTATE.restrictViolation,
        SQLSTATE.restrictViolation,
      ]);
      expect(row?.total).toBe(1);
    } finally {
      await isolated.$client.end();
      await database.drop();
    }
  });

  it('rejects ON CONFLICT DO UPDATE on an existing event', async () => {
    const expert = await makeUser(db, 'expert');
    const eventId = await recordEvent(expert.id);

    const state = await sqlStateOf(
      db.execute(sql`
        INSERT INTO events (id, actor_role, type, subject_type, subject_id)
        VALUES (${eventId}, 'system', 'a.b', 'user', ${newId()})
        ON CONFLICT (id) DO UPDATE SET type = 'a.rewritten'
      `),
    );

    expect(state).toBe(SQLSTATE.restrictViolation);
  });

  it('rejects a payload that is not an object or is larger than 8 kB', async () => {
    const base = { actorRole: 'system' as const, type: 'a.b', subjectType: 'user' };

    const array = await sqlStateOf(
      db.insert(events).values({ ...base, subjectId: newId(), payload: [1, 2] }),
    );
    const huge = await sqlStateOf(
      db.insert(events).values({ ...base, subjectId: newId(), payload: { cv: 'x'.repeat(9000) } }),
    );

    expect(array).toBe(SQLSTATE.checkViolation);
    expect(huge).toBe(SQLSTATE.checkViolation);
  });

  it('pages a timeline with equal timestamps without skipping or repeating rows', async () => {
    const expert = await makeUser(db, 'expert');
    const sameInstant = new Date('2026-01-01T00:00:00Z');
    const written: string[] = [];
    for (let index = 0; index < 5; index += 1)
      written.push(await recordEvent(expert.id, sameInstant));

    const page = (after: { occurredAt: Date; id: string } | null) =>
      db.execute<{ id: string; occurred_at: Date }>(sql`
        SELECT id, occurred_at FROM events
        WHERE expert_id = ${expert.id}
          AND (${after === null} OR (occurred_at, id) < (${after?.occurredAt.toISOString() ?? null}::timestamptz, ${after?.id ?? null}::uuid))
        ORDER BY occurred_at DESC, id DESC
        LIMIT 2
      `);
    const seen: string[] = [];
    let cursor: { occurredAt: Date; id: string } | null = null;
    for (;;) {
      const rows = await page(cursor);
      if (rows.length === 0) break;
      seen.push(...rows.map((row) => row.id));
      const last = rows[rows.length - 1];
      if (!last) break;
      cursor = { occurredAt: sameInstant, id: last.id };
    }

    expect(seen).toEqual([...written].reverse());
  });
});

describe('published versions cannot be rewritten', () => {
  it('refuses to delete a published assessment version, directly or through its assessment', async () => {
    const ops = await makeUser(db, 'ops');
    const { assessment, version } = await makeAssessment(db, ops.id);

    const direct = await sqlStateOf(
      db.delete(assessmentVersions).where(eq(assessmentVersions.id, version.id)),
    );
    const viaParent = await sqlStateOf(
      db.execute(sql`DELETE FROM assessments WHERE id = ${assessment.id}`),
    );

    expect(direct).toBe(SQLSTATE.restrictViolation);
    expect(viaParent).toBe(SQLSTATE.restrictViolation);
  });

  it('still lets a draft version be deleted', async () => {
    const ops = await makeUser(db, 'ops');
    const { version } = await makeAssessment(db, ops.id, { publish: false });

    await db.delete(assessmentVersions).where(eq(assessmentVersions.id, version.id));

    const rows = await db
      .select()
      .from(assessmentVersions)
      .where(eq(assessmentVersions.id, version.id));
    expect(rows).toEqual([]);
  });

  it('refuses to delete a published contract template version', async () => {
    const ops = await makeUser(db, 'ops');
    const { template, version } = await makeContractTemplate(db, ops.id);

    const direct = await sqlStateOf(
      db.delete(contractTemplateVersions).where(eq(contractTemplateVersions.id, version.id)),
    );
    const viaParent = await sqlStateOf(
      db.delete(contractTemplates).where(eq(contractTemplates.id, template.id)),
    );

    expect(direct).toBe(SQLSTATE.restrictViolation);
    expect(viaParent).toBe(SQLSTATE.restrictViolation);
  });

  it('refuses an attempt on a draft assessment version', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id, { publish: false });

    const state = await sqlStateOf(
      db.insert(assessmentAttempts).values({
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        attemptNumber: 1,
      }),
    );

    expect(state).toBe(SQLSTATE.checkViolation);
  });

  it('refuses a contract on a draft template version', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { template, version } = await makeContractTemplate(db, ops.id, { publish: false });

    const state = await sqlStateOf(
      db.insert(contracts).values({
        expertId: expert.id,
        templateId: template.id,
        templateVersionId: version.id,
      }),
    );

    expect(state).toBe(SQLSTATE.checkViolation);
  });

  it('refuses to change what a job step asks for once an application has that step', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const first = await makeAssessment(db, ops.id);
    const second = await makeAssessment(db, ops.id);
    const job = await makeJob(db, ops.id);
    const used = await makeJobStep(db, job.id, 1, 'assessment', first.assessment.id);
    const unused = await makeJobStep(db, job.id, 2, 'cv');
    const application = await makeApplication(db, expert.id, job.id);
    await makeApplicationStep(db, application, used.id);

    const repointed = await sqlStateOf(
      db
        .update(jobSteps)
        .set({ assessmentId: second.assessment.id })
        .where(eq(jobSteps.id, used.id)),
    );
    // Position and config stay editable, and so does a step nobody has taken.
    await db
      .update(jobSteps)
      .set({ position: 5, config: { a: 1 } })
      .where(eq(jobSteps.id, used.id));
    await db.update(jobSteps).set({ kind: 'details' }).where(eq(jobSteps.id, unused.id));

    expect(repointed).toBe(SQLSTATE.restrictViolation);
  });
});

describe('signed contracts', () => {
  async function signedContract() {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { template, version } = await makeContractTemplate(db, ops.id);
    const other = await makeContractTemplate(db, ops.id);
    const [contract] = await db
      .insert(contracts)
      .values({
        expertId: expert.id,
        templateId: template.id,
        templateVersionId: version.id,
        status: 'signed',
        signedAt: new Date(),
        signedSha256: 'a'.repeat(64),
        signerName: 'Test Person',
        mergeData: { legal_name: 'Test Person' },
      })
      .returning();
    if (!contract) throw new Error('insert returned no row');
    return { contract, other, expert, template, version };
  }

  it('freezes the evidence of a signed contract', async () => {
    const { contract, other } = await signedContract();
    const where = eq(contracts.id, contract.id);

    const states = [
      await sqlStateOf(
        db
          .update(contracts)
          .set({ signedSha256: 'b'.repeat(64) })
          .where(where),
      ),
      await sqlStateOf(
        db
          .update(contracts)
          .set({ signedAt: new Date(0) })
          .where(where),
      ),
      await sqlStateOf(
        db
          .update(contracts)
          .set({ templateId: other.template.id, templateVersionId: other.version.id })
          .where(where),
      ),
      await sqlStateOf(db.update(contracts).set({ status: 'draft' }).where(where)),
    ];

    expect(states).toEqual(states.map(() => SQLSTATE.restrictViolation));
  });

  // Who may clear the personal columns is covered in frozen-records.test.ts.
  it('still lets ops void a signed contract', async () => {
    const { contract } = await signedContract();

    const [voided] = await db
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date(), voidReason: 'Superseded.' })
      .where(eq(contracts.id, contract.id))
      .returning();

    expect(voided?.status).toBe('voided');
  });

  it('allows one open contract per expert, template and application', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { template, version } = await makeContractTemplate(db, ops.id);
    const row = { expertId: expert.id, templateId: template.id, templateVersionId: version.id };
    await db.insert(contracts).values({ ...row, status: 'sent' });

    const second = await sqlStateOf(db.insert(contracts).values({ ...row, status: 'draft' }));
    // A signed or voided contract does not block the next one.
    await db
      .update(contracts)
      .set({ status: 'voided', voidedAt: new Date() })
      .where(eq(contracts.expertId, expert.id));
    await db.insert(contracts).values({ ...row, status: 'sent' });

    expect(second).toBe(SQLSTATE.uniqueViolation);
  });

  it('rejects a contract whose template version belongs to another template', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const first = await makeContractTemplate(db, ops.id);
    const second = await makeContractTemplate(db, ops.id);

    const state = await sqlStateOf(
      db.insert(contracts).values({
        expertId: expert.id,
        templateId: first.template.id,
        templateVersionId: second.version.id,
      }),
    );

    expect(state).toBe(SQLSTATE.foreignKeyViolation);
  });
});

describe('attempt limit', () => {
  async function setUp(maxAttempts: number | null) {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id, { maxAttempts });
    return {
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
    };
  }

  it('rejects the attempt after the last allowed one, whatever number the writer picks', async () => {
    const attempt = await setUp(2);
    await db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 1, status: 'expired' });
    await db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 2, status: 'expired' });

    const third = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 3 }),
    );
    const far = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 50, status: 'expired' }),
    );

    expect(third).toBe(SQLSTATE.checkViolation);
    expect(far).toBe(SQLSTATE.checkViolation);
  });

  it('does not count voided attempts, and allows any number when there is no limit', async () => {
    const limited = await setUp(1);
    await db.insert(assessmentAttempts).values({ ...limited, attemptNumber: 1, status: 'voided' });
    await db.insert(assessmentAttempts).values({ ...limited, attemptNumber: 2 });

    const unlimited = await setUp(null);
    for (let number = 1; number <= 4; number += 1) {
      await db
        .insert(assessmentAttempts)
        .values({ ...unlimited, attemptNumber: number, status: 'expired' });
    }

    const rows = await db
      .select()
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.expertId, unlimited.expertId));
    expect(rows).toHaveLength(4);
  });

  it('lets exactly max_attempts through when twenty requests race', async () => {
    const attempt = await setUp(3);
    const pool = postgres(inject('databaseUrl'), { max: 20, onnotice: () => {} });
    try {
      const results = await Promise.allSettled(
        Array.from(
          { length: 20 },
          (_, index) =>
            pool`
            INSERT INTO assessment_attempts
              (id, expert_id, assessment_id, assessment_version_id, attempt_number, status)
            VALUES
              (${newId()}, ${attempt.expertId}, ${attempt.assessmentId},
               ${attempt.assessmentVersionId}, ${index + 1}, 'expired')
          `,
        ),
      );

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
      // The other seventeen must fail because of the limit, not for some
      // unrelated reason such as a connection error or a deadlock.
      const rejections = await Promise.all(
        results.flatMap((result) =>
          result.status === 'rejected' ? [rejectionOf(Promise.reject(result.reason))] : [],
        ),
      );
      expect(rejections).toEqual(
        Array.from({ length: 17 }, () => ({
          code: SQLSTATE.checkViolation,
          constraint: 'assessment_attempts_max_attempts',
        })),
      );
    } finally {
      await pool.end();
    }
  });

  it('survives a bulk insert for more experts than the server has lock slots', async () => {
    // An advisory lock per expert would run out of shared lock memory here
    // (64 x max_connections slots by default). Row locks do not.
    const attempt = await setUp(3);
    const marker = `bulk-${newId()}`;
    await db.execute(sql`
      INSERT INTO users (id, role, email, password_hash, full_name)
      SELECT gen_random_uuid(), 'expert', ${marker} || '-' || n || '@example.test', 'x', ${marker}
      FROM generate_series(1, 8000) AS n
    `);

    await db.execute(sql`
      INSERT INTO assessment_attempts
        (id, expert_id, assessment_id, assessment_version_id, attempt_number, status, responses)
      SELECT gen_random_uuid(), id, ${attempt.assessmentId}, ${attempt.assessmentVersionId}, 1,
             'expired', '{"q1": "answer"}'
      FROM users WHERE full_name = ${marker}
      ORDER BY id
    `);
    // The personal-data guard on its own, without the attempt limit's lock.
    await db.execute(sql`
      UPDATE expert_profiles SET headline = 'Bulk edit'
      WHERE user_id IN (SELECT id FROM users WHERE full_name = ${marker})
    `);

    const [row] = await db.execute<{ total: number }>(sql`
      SELECT count(*)::int AS total FROM assessment_attempts
      WHERE assessment_id = ${attempt.assessmentId}
    `);
    expect(row?.total).toBe(8000);
  });
});

describe('rows cannot be linked across experts or jobs', () => {
  it('rejects an application step that belongs to another job', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const job = await makeJob(db, ops.id);
    const otherJob = await makeJob(db, ops.id);
    const foreignStep = await makeJobStep(db, otherJob.id, 1, 'cv');
    const application = await makeApplication(db, expert.id, job.id);

    const wrongStep = await sqlStateOf(
      db
        .insert(applicationSteps)
        .values({ applicationId: application.id, jobId: job.id, jobStepId: foreignStep.id }),
    );
    const wrongJob = await sqlStateOf(
      db
        .insert(applicationSteps)
        .values({ applicationId: application.id, jobId: otherJob.id, jobStepId: foreignStep.id }),
    );

    expect(wrongStep).toBe(SQLSTATE.foreignKeyViolation);
    expect(wrongJob).toBe(SQLSTATE.foreignKeyViolation);
  });

  it("rejects an attempt filed under another expert's application step", async () => {
    const ops = await makeUser(db, 'ops');
    const owner = await makeUser(db, 'expert');
    const intruder = await makeUser(db, 'expert');
    const { assessment, version } = await makeAssessment(db, ops.id);
    const job = await makeJob(db, ops.id);
    const jobStep = await makeJobStep(db, job.id, 1, 'assessment', assessment.id);
    const application = await makeApplication(db, owner.id, job.id);
    const step = await makeApplicationStep(db, application, jobStep.id);
    const attempt = {
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
      attemptNumber: 1,
      applicationId: application.id,
      applicationStepId: step.id,
    };

    const wrongExpert = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, expertId: intruder.id }),
    );
    const halfLinked = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, expertId: owner.id, applicationId: null }),
    );
    await db.insert(assessmentAttempts).values({ ...attempt, expertId: owner.id });

    expect(wrongExpert).toBe(SQLSTATE.foreignKeyViolation);
    expect(halfLinked).toBe(SQLSTATE.checkViolation);
  });

  it("rejects an assignment or a contract that cites another expert's application", async () => {
    const ops = await makeUser(db, 'ops');
    const owner = await makeUser(db, 'expert');
    const other = await makeUser(db, 'expert');
    const project = await makeProject(db, ops.id);
    const job = await makeJob(db, ops.id, project.id);
    const application = await makeApplication(db, owner.id, job.id);
    const { template, version } = await makeContractTemplate(db, ops.id);

    const assignment = await sqlStateOf(
      db.insert(projectAssignments).values({
        projectId: project.id,
        expertId: other.id,
        applicationId: application.id,
        assignedBy: ops.id,
      }),
    );
    const contract = await sqlStateOf(
      db.insert(contracts).values({
        expertId: other.id,
        applicationId: application.id,
        templateId: template.id,
        templateVersionId: version.id,
      }),
    );

    expect(assignment).toBe(SQLSTATE.foreignKeyViolation);
    expect(contract).toBe(SQLSTATE.foreignKeyViolation);
  });
});

describe('tags', () => {
  it('rejects tags that are not lower-case and trimmed, on every tag column', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const where = eq(expertProfiles.userId, expert.id);

    const states = [
      await sqlStateOf(
        db
          .update(expertProfiles)
          .set({ skills: ['Python'] })
          .where(where),
      ),
      await sqlStateOf(
        db
          .update(expertProfiles)
          .set({ domains: [' finance'] })
          .where(where),
      ),
      await sqlStateOf(
        db
          .update(expertProfiles)
          .set({ skills: [''] })
          .where(where),
      ),
      await sqlStateOf(
        db
          .update(expertProfiles)
          .set({ skills: ['sql', 'sql'] })
          .where(where),
      ),
      await sqlStateOf(
        db
          .insert(jobs)
          .values({ title: 'T', description: 'D', createdBy: ops.id, skills: ['SQL'] }),
      ),
      await sqlStateOf(
        db.insert(projects).values({ name: 'P', createdBy: ops.id, requiredDomains: ['Law'] }),
      ),
    ];
    await db
      .update(expertProfiles)
      .set({ skills: ['python', 'machine learning', 'c++'] })
      .where(where);

    expect(states).toEqual(states.map(() => SQLSTATE.checkViolation));
  });
});

describe('status clocks', () => {
  it('moves status_changed_at when the status changes and the writer did not set it', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const job = await makeJob(db, ops.id);
    const jobStep = await makeJobStep(db, job.id, 1, 'cv');
    const longAgo = new Date('2020-01-01T00:00:00Z');
    const [application] = await db
      .insert(applications)
      .values({ expertId: expert.id, jobId: job.id, statusChangedAt: longAgo })
      .returning();
    if (!application) throw new Error('insert returned no row');
    const [step] = await db
      .insert(applicationSteps)
      .values({
        applicationId: application.id,
        jobId: job.id,
        jobStepId: jobStep.id,
        statusChangedAt: longAgo,
      })
      .returning();
    if (!step) throw new Error('insert returned no row');

    const [sameStatus] = await db
      .update(applications)
      .set({ declineReason: 'n/a' })
      .where(eq(applications.id, application.id))
      .returning();
    const [moved] = await db
      .update(applications)
      .set({ status: 'submitted', submittedAt: new Date() })
      .where(eq(applications.id, application.id))
      .returning();
    const [movedStep] = await db
      .update(applicationSteps)
      .set({ status: 'available' })
      .where(eq(applicationSteps.id, step.id))
      .returning();

    expect(sameStatus?.statusChangedAt).toEqual(longAgo);
    expect(moved?.statusChangedAt.getTime()).toBeGreaterThan(longAgo.getTime());
    expect(movedStep?.statusChangedAt.getTime()).toBeGreaterThan(longAgo.getTime());
  });

  it('requires the timestamp that goes with a terminal application status', async () => {
    const ops = await makeUser(db, 'ops');
    const expert = await makeUser(db, 'expert');
    const job = await makeJob(db, ops.id);
    const application = await makeApplication(db, expert.id, job.id);
    const where = eq(applications.id, application.id);

    const withdrawn = await sqlStateOf(
      db.update(applications).set({ status: 'withdrawn' }).where(where),
    );
    const declined = await sqlStateOf(
      db.update(applications).set({ status: 'declined', submittedAt: new Date() }).where(where),
    );

    expect(withdrawn).toBe(SQLSTATE.checkViolation);
    expect(declined).toBe(SQLSTATE.checkViolation);
  });
});

describe('rules every table must follow, including tables feature teams add', () => {
  it('has the set_updated_at trigger on every table with an updated_at column', async () => {
    const missing = await db.execute<{ table_name: string }>(sql`
      SELECT c.table_name::text
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'updated_at'
        AND t.table_type = 'BASE TABLE'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_trigger g
          JOIN pg_proc p ON p.oid = g.tgfoid
          WHERE g.tgrelid = format('public.%I', c.table_name)::regclass
            AND p.proname = 'set_updated_at'
        )
    `);

    expect(missing).toEqual([]);
  });

  it('declares no descending index column as NULLS LAST (it could not serve ORDER BY ... DESC)', async () => {
    const wrong = await db.execute<{ indexname: string }>(sql`
      SELECT indexname::text FROM pg_indexes
      WHERE schemaname = 'public' AND indexdef ~ 'DESC NULLS LAST'
    `);

    expect(wrong).toEqual([]);
  });

  it('keeps the events triggers enabled in every replication mode', async () => {
    const rows = await db.execute<{ tgname: string; tgenabled: string }>(sql`
      SELECT tgname::text, tgenabled::text FROM pg_trigger
      WHERE tgrelid = 'public.events'::regclass AND NOT tgisinternal
      ORDER BY tgname
    `);

    expect(rows.map((row) => ({ ...row }))).toEqual([
      { tgname: 'events_append_only', tgenabled: 'A' },
      { tgname: 'events_no_truncate', tgenabled: 'A' },
    ]);
  });
});
