import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import {
  applications,
  assessmentAttempts,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  events,
  expertProfiles,
  jobSteps,
  jobs,
  offers,
  projectAssignments,
  projects,
  sessions,
  users,
  type UserRole,
} from './schema/index.js';
import { createTestDatabase, loadTestEnv } from './testing/index.js';

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';
const CHECK_VIOLATION = '23514';
const RESTRICT_VIOLATION = '23001';

let db: Db;

beforeAll(() => {
  db = createDb(inject('databaseUrl'), { max: 4 });
});

afterAll(async () => {
  await db.$client.end();
});

/** Run a statement that must fail and return the Postgres SQLSTATE it failed with. */
async function sqlStateOf(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error) {
    let current: unknown = error;
    while (current instanceof Error) {
      if ('code' in current && typeof current.code === 'string') return current.code;
      current = current.cause;
    }
    throw error;
  }
  throw new Error('expected the statement to be rejected, but it succeeded');
}

async function makeUser(role: UserRole, overrides: Partial<typeof users.$inferInsert> = {}) {
  const id = newId();
  const [user] = await db
    .insert(users)
    .values({
      id,
      role,
      email: `${id}@example.test`,
      passwordHash: 'not-a-real-hash',
      fullName: 'Test Person',
      ...overrides,
    })
    .returning();
  if (!user) throw new Error('insert returned no row');
  return user;
}

async function makeJob(createdBy: string, projectId: string | null = null) {
  const [job] = await db
    .insert(jobs)
    .values({ projectId, title: 'Data engineer', description: 'Build pipelines.', createdBy })
    .returning();
  if (!job) throw new Error('insert returned no row');
  return job;
}

async function makeProject(createdBy: string) {
  const [project] = await db.insert(projects).values({ name: 'Atlas', createdBy }).returning();
  if (!project) throw new Error('insert returned no row');
  return project;
}

async function makeAssessment(createdBy: string, publish: boolean) {
  const [assessment] = await db
    .insert(assessments)
    .values({ kind: 'quiz', title: 'SQL quiz', createdBy })
    .returning();
  if (!assessment) throw new Error('insert returned no row');
  const [version] = await db
    .insert(assessmentVersions)
    .values({
      assessmentId: assessment.id,
      version: 1,
      content: { questions: [] },
      passScore: 70,
      maxAttempts: 2,
      publishedAt: publish ? new Date() : null,
      createdBy,
    })
    .returning();
  if (!version) throw new Error('insert returned no row');
  return { assessment, version };
}

describe('applications', () => {
  it('rejects a second application by the same expert to the same job', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);
    await db.insert(applications).values({ expertId: expert.id, jobId: job.id });

    const state = await sqlStateOf(
      db.insert(applications).values({ expertId: expert.id, jobId: job.id }),
    );

    expect(state).toBe(UNIQUE_VIOLATION);
  });

  it('lets the same expert apply to two different jobs', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const first = await makeJob(ops.id);
    const second = await makeJob(ops.id);

    await db.insert(applications).values([
      { expertId: expert.id, jobId: first.id },
      { expertId: expert.id, jobId: second.id },
    ]);

    const rows = await db.select().from(applications).where(eq(applications.expertId, expert.id));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'draft')).toBe(true);
  });

  it('rejects a status outside the allowed list', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);

    const state = await sqlStateOf(
      db.execute(sql`
        INSERT INTO applications (id, expert_id, job_id, status)
        VALUES (${newId()}, ${expert.id}, ${job.id}, 'hired')
      `),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });

  it('rejects a submitted application with no submission time', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);

    const state = await sqlStateOf(
      db.insert(applications).values({ expertId: expert.id, jobId: job.id, status: 'submitted' }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });

  it('rejects an application owned by an ops user', async () => {
    const ops = await makeUser('ops');
    const job = await makeJob(ops.id);

    const state = await sqlStateOf(
      db.insert(applications).values({ expertId: ops.id, jobId: job.id }),
    );

    expect(state).toBe(FOREIGN_KEY_VIOLATION);
  });
});

describe('jobs', () => {
  it('allows a job with no project (evergreen listing)', async () => {
    const ops = await makeUser('ops');

    const job = await makeJob(ops.id, null);

    expect(job.projectId).toBeNull();
  });

  it('allows a job tied to a project', async () => {
    const ops = await makeUser('ops');
    const project = await makeProject(ops.id);

    const job = await makeJob(ops.id, project.id);

    expect(job.projectId).toBe(project.id);
  });

  it('rejects a rate without a currency', async () => {
    const ops = await makeUser('ops');

    const state = await sqlStateOf(
      db.insert(jobs).values({
        title: 'Analyst',
        description: 'Analyse.',
        createdBy: ops.id,
        rateMinMinor: 5000,
        rateMaxMinor: 9000,
        rateUnit: 'hour',
      }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });

  it('rejects an assessment step with no assessment, and a cv step with one', async () => {
    const ops = await makeUser('ops');
    const job = await makeJob(ops.id);
    const { assessment } = await makeAssessment(ops.id, true);

    const missing = await sqlStateOf(
      db.insert(jobSteps).values({ jobId: job.id, position: 1, kind: 'assessment' }),
    );
    const unexpected = await sqlStateOf(
      db
        .insert(jobSteps)
        .values({ jobId: job.id, position: 1, kind: 'cv', assessmentId: assessment.id }),
    );

    expect(missing).toBe(CHECK_VIOLATION);
    expect(unexpected).toBe(CHECK_VIOLATION);
  });

  it('rejects two steps at the same position and the same step kind twice', async () => {
    const ops = await makeUser('ops');
    const job = await makeJob(ops.id);
    await db.insert(jobSteps).values({ jobId: job.id, position: 1, kind: 'cv' });

    const samePosition = await sqlStateOf(
      db.insert(jobSteps).values({ jobId: job.id, position: 1, kind: 'details' }),
    );
    const sameKind = await sqlStateOf(
      db.insert(jobSteps).values({ jobId: job.id, position: 2, kind: 'cv' }),
    );

    expect(samePosition).toBe(UNIQUE_VIOLATION);
    expect(sameKind).toBe(UNIQUE_VIOLATION);
  });
});

describe('events', () => {
  async function recordEvent() {
    const expert = await makeUser('expert');
    const [event] = await db
      .insert(events)
      .values({
        actorUserId: expert.id,
        actorRole: 'expert',
        type: 'application.submitted',
        subjectType: 'application',
        subjectId: newId(),
        expertId: expert.id,
        payload: { from: 'draft', to: 'submitted' },
      })
      .returning();
    if (!event) throw new Error('insert returned no row');
    return event;
  }

  it('stores an event and reads it back', async () => {
    const event = await recordEvent();

    expect(event.payload).toEqual({ from: 'draft', to: 'submitted' });
    expect(event.occurredAt).toBeInstanceOf(Date);
  });

  it('rejects UPDATE', async () => {
    const event = await recordEvent();

    const state = await sqlStateOf(
      db.execute(sql`UPDATE events SET type = 'application.declined' WHERE id = ${event.id}`),
    );

    expect(state).toBe(RESTRICT_VIOLATION);
  });

  it('rejects DELETE', async () => {
    const event = await recordEvent();

    const state = await sqlStateOf(db.execute(sql`DELETE FROM events WHERE id = ${event.id}`));

    expect(state).toBe(RESTRICT_VIOLATION);
    const [row] = await db.select().from(events).where(eq(events.id, event.id));
    expect(row?.type).toBe('application.submitted');
  });

  it('rejects TRUNCATE', async () => {
    // TRUNCATE locks whole tables, so in the shared database it can deadlock other test files.
    const database = await createTestDatabase(loadTestEnv().DATABASE_URL);
    const isolated = createDb(database.url, { max: 1 });
    try {
      const state = await sqlStateOf(isolated.execute(sql`TRUNCATE events CASCADE`));

      expect(state).toBe(RESTRICT_VIOLATION);
    } finally {
      await isolated.$client.end();
      await database.drop();
    }
  });

  it('accepts a system event with no actor, and rejects a system event with one', async () => {
    const ops = await makeUser('ops');
    const base = { type: 'session.expired', subjectType: 'session', subjectId: newId() };

    await db.insert(events).values({ ...base, actorUserId: null, actorRole: 'system' });
    const state = await sqlStateOf(
      db.insert(events).values({ ...base, actorUserId: ops.id, actorRole: 'system' }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });

  it('rejects a type that is not <entity>.<verb>', async () => {
    const state = await sqlStateOf(
      db.insert(events).values({
        actorRole: 'system',
        type: 'ApplicationSubmitted',
        subjectType: 'application',
        subjectId: newId(),
      }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });
});

describe('users', () => {
  it('refuses to delete an expert who has an application', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);
    await db.insert(applications).values({ expertId: expert.id, jobId: job.id });

    const state = await sqlStateOf(db.delete(users).where(eq(users.id, expert.id)));

    expect(state).toBe(FOREIGN_KEY_VIOLATION);
    const [row] = await db.select().from(users).where(eq(users.id, expert.id));
    expect(row?.id).toBe(expert.id);
  });

  it('deletes a user with no history, along with their sessions and profile', async () => {
    const expert = await makeUser('expert');
    await db.insert(sessions).values({
      userId: expert.id,
      tokenHash: newId(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    await db.delete(users).where(eq(users.id, expert.id));

    const left = await db.select().from(sessions).where(eq(sessions.userId, expert.id));
    const profile = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    expect(left).toHaveLength(0);
    expect(profile).toHaveLength(0);
  });

  it('treats emails that differ only by case as the same address', async () => {
    const id = newId();
    await makeUser('expert', { email: `Case.${id}@Example.test` });

    const state = await sqlStateOf(makeUser('expert', { email: `case.${id}@example.test` }));

    expect(state).toBe(UNIQUE_VIOLATION);
  });

  it('derives a normalised email for duplicate detection', async () => {
    const tag = newId().replaceAll('-', '');
    const gmail = await makeUser('expert', { email: `Jo.Smith.${tag}+jobs@Googlemail.com` });
    const gmailOriginal = await makeUser('expert', { email: `josmith${tag}@gmail.com` });
    const other = await makeUser('expert', { email: `Jo.Smith.${tag}+jobs@Example.test` });
    const otherOriginal = await makeUser('expert', { email: `jo.smith.${tag}@example.test` });

    expect(gmail.emailNormalized).toBe(`josmith${tag}@gmail.com`);
    expect(gmail.emailNormalized).toBe(gmailOriginal.emailNormalized);
    expect(other.emailNormalized).toBe(`jo.smith.${tag}@example.test`);
    expect(other.emailNormalized).toBe(otherOriginal.emailNormalized);
  });

  it('rejects a role outside expert and ops', async () => {
    const id = newId();

    const state = await sqlStateOf(
      db.execute(sql`
        INSERT INTO users (id, role, email, password_hash, full_name)
        VALUES (${id}, 'admin', ${`${id}@example.test`}, 'x', 'Admin')
      `),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });

  it('bumps updated_at on every update', async () => {
    const user = await makeUser('ops');

    const [updated] = await db
      .update(users)
      .set({ fullName: 'Renamed Person' })
      .where(eq(users.id, user.id))
      // Compared in SQL, because a JavaScript Date drops the microseconds.
      .returning({ bumped: sql<boolean>`${users.updatedAt} > ${users.createdAt}` });

    expect(updated?.bumped).toBe(true);
  });
});

describe('expert profiles', () => {
  it('creates an empty profile for every new expert, and none for ops', async () => {
    const expert = await makeUser('expert');
    const ops = await makeUser('ops');

    const [profile] = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expert.id));
    const opsProfile = await db
      .select()
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, ops.id));

    expect(profile?.skills).toEqual([]);
    expect(profile?.embedding).toBeNull();
    expect(opsProfile).toHaveLength(0);
  });

  it('refuses a profile for an ops user', async () => {
    const ops = await makeUser('ops');

    const state = await sqlStateOf(db.insert(expertProfiles).values({ userId: ops.id }));

    expect(state).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('derives a digits-only phone for duplicate detection', async () => {
    const expert = await makeUser('expert');

    const [profile] = await db
      .update(expertProfiles)
      .set({ phone: '+44 (0)20 7946-0958' })
      .where(eq(expertProfiles.userId, expert.id))
      .returning();

    expect(profile?.phoneNormalized).toBe('4402079460958');
  });

  it('stores and returns a 1024-dimension embedding, and rejects another size', async () => {
    const expert = await makeUser('expert');
    const embedding = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));

    const [profile] = await db
      .update(expertProfiles)
      .set({ embedding })
      .where(eq(expertProfiles.userId, expert.id))
      .returning();
    const state = await sqlStateOf(
      db
        .update(expertProfiles)
        .set({ embedding: [1, 0, 0] })
        .where(eq(expertProfiles.userId, expert.id)),
    );

    expect(profile?.embedding).toHaveLength(1024);
    expect(state).toBe('22000');
  });
});

describe('assessments', () => {
  it('locks a version once it is published, and leaves drafts editable', async () => {
    const ops = await makeUser('ops');
    const published = await makeAssessment(ops.id, true);
    const draft = await makeAssessment(ops.id, false);

    const state = await sqlStateOf(
      db
        .update(assessmentVersions)
        .set({ passScore: 10 })
        .where(eq(assessmentVersions.id, published.version.id)),
    );
    const [edited] = await db
      .update(assessmentVersions)
      .set({ passScore: 80 })
      .where(eq(assessmentVersions.id, draft.version.id))
      .returning();

    expect(state).toBe(RESTRICT_VIOLATION);
    expect(edited?.passScore).toBe(80);
  });

  it('rejects a reused attempt number and a second open attempt', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const { assessment, version } = await makeAssessment(ops.id, true);
    const attempt = {
      expertId: expert.id,
      assessmentId: assessment.id,
      assessmentVersionId: version.id,
    };
    await db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 1 });

    const sameNumber = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 1, status: 'voided' }),
    );
    const secondOpen = await sqlStateOf(
      db.insert(assessmentAttempts).values({ ...attempt, attemptNumber: 2 }),
    );

    expect(sameNumber).toBe(UNIQUE_VIOLATION);
    expect(secondOpen).toBe(UNIQUE_VIOLATION);
  });

  it('rejects an attempt whose version belongs to another assessment', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const first = await makeAssessment(ops.id, true);
    const second = await makeAssessment(ops.id, true);

    const state = await sqlStateOf(
      db.insert(assessmentAttempts).values({
        expertId: expert.id,
        assessmentId: first.assessment.id,
        assessmentVersionId: second.version.id,
        attemptNumber: 1,
      }),
    );

    expect(state).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('rejects a graded attempt with no score', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const { assessment, version } = await makeAssessment(ops.id, true);

    const state = await sqlStateOf(
      db.insert(assessmentAttempts).values({
        expertId: expert.id,
        assessmentId: assessment.id,
        assessmentVersionId: version.id,
        attemptNumber: 1,
        status: 'graded',
      }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });
});

describe('contract templates', () => {
  it('locks a template version once it is published', async () => {
    const ops = await makeUser('ops');
    const [template] = await db
      .insert(contractTemplates)
      .values({ key: `msa_${newId().replaceAll('-', '')}`, name: 'MSA', createdBy: ops.id })
      .returning();
    if (!template) throw new Error('insert returned no row');
    const [version] = await db
      .insert(contractTemplateVersions)
      .values({
        templateId: template.id,
        version: 1,
        body: 'Agreement between {{legal_name}} and Aptura.',
        publishedAt: new Date(),
        createdBy: ops.id,
      })
      .returning();
    if (!version) throw new Error('insert returned no row');

    const state = await sqlStateOf(
      db
        .update(contractTemplateVersions)
        .set({ body: 'Changed after signing.' })
        .where(eq(contractTemplateVersions.id, version.id)),
    );

    expect(state).toBe(RESTRICT_VIOLATION);
  });
});

describe('offers', () => {
  it('allows one live offer per application, and a new one after the first is declined', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);
    const [application] = await db
      .insert(applications)
      .values({ expertId: expert.id, jobId: job.id })
      .returning();
    if (!application) throw new Error('insert returned no row');
    const offer = {
      applicationId: application.id,
      rateMinor: 12000,
      currency: 'USD',
      createdBy: ops.id,
    };
    const [first] = await db.insert(offers).values(offer).returning();
    if (!first) throw new Error('insert returned no row');

    const state = await sqlStateOf(db.insert(offers).values(offer));
    await db
      .update(offers)
      .set({ status: 'declined', sentAt: new Date(), respondedAt: new Date() })
      .where(eq(offers.id, first.id));
    const [second] = await db.insert(offers).values(offer).returning();

    expect(state).toBe(UNIQUE_VIOLATION);
    expect(second?.status).toBe('draft');
  });

  it('rejects a lower-case currency code', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const job = await makeJob(ops.id);
    const [application] = await db
      .insert(applications)
      .values({ expertId: expert.id, jobId: job.id })
      .returning();
    if (!application) throw new Error('insert returned no row');

    const state = await sqlStateOf(
      db.insert(offers).values({
        applicationId: application.id,
        rateMinor: 12000,
        currency: 'usd',
        createdBy: ops.id,
      }),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });
});

describe('project assignments', () => {
  it('allows one active assignment per expert per project, and a new stint after removal', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const project = await makeProject(ops.id);
    const assignment = { projectId: project.id, expertId: expert.id, assignedBy: ops.id };
    const [first] = await db.insert(projectAssignments).values(assignment).returning();
    if (!first) throw new Error('insert returned no row');

    const state = await sqlStateOf(db.insert(projectAssignments).values(assignment));
    await db
      .update(projectAssignments)
      .set({
        status: 'removed',
        removalReason: 'project_ended',
        removedBy: ops.id,
        endedAt: new Date(),
      })
      .where(eq(projectAssignments.id, first.id));
    const [second] = await db.insert(projectAssignments).values(assignment).returning();

    expect(state).toBe(UNIQUE_VIOLATION);
    expect(second?.status).toBe('active');
  });

  it('rejects a removal with no reason', async () => {
    const ops = await makeUser('ops');
    const expert = await makeUser('expert');
    const project = await makeProject(ops.id);
    const [assignment] = await db
      .insert(projectAssignments)
      .values({ projectId: project.id, expertId: expert.id, assignedBy: ops.id })
      .returning();
    if (!assignment) throw new Error('insert returned no row');

    const state = await sqlStateOf(
      db
        .update(projectAssignments)
        .set({ status: 'removed', endedAt: new Date() })
        .where(eq(projectAssignments.id, assignment.id)),
    );

    expect(state).toBe(CHECK_VIOLATION);
  });
});

describe('schema-wide rules', () => {
  it('has an index leading with the columns of every foreign key', async () => {
    const unindexed = await db.execute<{ table_name: string; constraint_name: string }>(sql`
      SELECT c.conrelid::regclass::text AS table_name, c.conname AS constraint_name
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f'
        AND n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_index i
          WHERE i.indrelid = c.conrelid
            AND (
              SELECT array_agg(key ORDER BY key)
              FROM unnest((i.indkey::int2[])[0:cardinality(c.conkey) - 1]) AS key
            ) = (SELECT array_agg(key ORDER BY key) FROM unnest(c.conkey) AS key)
        )
        -- A unique index on some of the columns finds the rows just as fast.
        AND NOT EXISTS (
          SELECT 1
          FROM pg_index i
          WHERE i.indrelid = c.conrelid
            AND i.indisunique
            AND i.indpred IS NULL
            AND (i.indkey::int2[])[0:i.indnkeyatts - 1] <@ c.conkey
        )
    `);

    expect(unindexed).toEqual([]);
  });

  it('gives every foreign key an explicit ON DELETE rule', async () => {
    const implicit = await db.execute<{ constraint_name: string }>(sql`
      SELECT c.conname AS constraint_name
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f' AND n.nspname = 'public' AND c.confdeltype = 'a'
    `);

    expect(implicit).toEqual([]);
  });

  it('has the search indexes: GIN on skills and domains, trigram on names, HNSW on embeddings', async () => {
    const rows = await db.execute<{ indexname: string; indexdef: string }>(sql`
      SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
    `);
    const definitionOf = (name: string): string =>
      rows.find((row) => row.indexname === name)?.indexdef ?? '';

    expect(definitionOf('expert_profiles_skills_gin_idx')).toMatch(/USING gin \(skills\)/);
    expect(definitionOf('expert_profiles_domains_gin_idx')).toMatch(/USING gin \(domains\)/);
    expect(definitionOf('users_full_name_trgm_idx')).toMatch(
      /USING gin \(full_name gin_trgm_ops\)/,
    );
    expect(definitionOf('expert_profiles_embedding_hnsw_idx')).toMatch(
      /USING hnsw \(embedding vector_cosine_ops\)/,
    );
    expect(definitionOf('events_expert_timeline_idx')).toMatch(
      /\(expert_id, occurred_at DESC, id DESC\)/,
    );
    expect(definitionOf('users_email_normalized_idx')).toMatch(/\(email_normalized\)/);
    expect(definitionOf('expert_profiles_phone_normalized_idx')).toMatch(/\(phone_normalized\)/);
  });

  it('keeps every identifier within the 63-character limit so names are never truncated', async () => {
    const [row] = await db.execute<{ longest: number }>(sql`
      SELECT max(length(name))::int AS longest
      FROM (
        SELECT conname::text AS name FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace
        UNION ALL
        SELECT indexname::text FROM pg_indexes WHERE schemaname = 'public'
      ) AS names
    `);

    expect(row?.longest).toBeLessThan(63);
  });
});
