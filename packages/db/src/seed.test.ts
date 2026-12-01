import { verify } from '@node-rs/argon2';
import { count, eq, isNull, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { APPLICATION_STATUSES } from './enums.js';
import {
  applicationSteps,
  applications,
  assessmentVersions,
  assessments,
  contractTemplateVersions,
  contractTemplates,
  contracts,
  events,
  expertProfiles,
  integritySignals,
  jobs,
  offers,
  projectAssignments,
  projects,
  users,
} from './schema/index.js';
import { SEED_EMAILS, seed, type SeedSummary } from './seed.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';
import { wipeDatabase } from './wipe.js';
import { runMigrations } from './migrate.js';

const PASSWORD = 'seed-test-password';

let database: TestDatabase;
let db: Db;
let summary: SeedSummary;

// The seed is checked in its own database so its counts are exact.
beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url, { max: 2 });
  summary = await seed(db, { password: PASSWORD });
});

afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

async function countRows(table: PgTable): Promise<number> {
  const [row] = await db.select({ value: count() }).from(table);
  return row?.value ?? 0;
}

describe('seed', () => {
  it('publishes paid listings for every job unit and records the terms of each seeded offer', async () => {
    const published = await db.execute<{ rate_unit: string | null }>(sql`
      SELECT DISTINCT rate_unit FROM jobs WHERE status = 'published' ORDER BY rate_unit
    `);
    const sent = await db
      .select({
        payload: events.payload,
        applicationId: offers.applicationId,
        rateMinor: offers.rateMinor,
        currency: offers.currency,
        rateUnit: offers.rateUnit,
      })
      .from(events)
      .innerJoin(offers, eq(events.subjectId, offers.id))
      .where(eq(events.type, 'offer.sent'));

    expect(published.map((row) => row.rate_unit)).toEqual(['case', 'hour', 'task']);
    expect(sent).toHaveLength(await countRows(offers));
    expect(new Set(sent.map((row) => row.rateUnit))).toEqual(new Set(['case', 'hour', 'task']));
    for (const { payload, ...terms } of sent) {
      expect(payload).toMatchObject(terms);
    }

    const staffed = await db
      .select({ unit: offers.rateUnit })
      .from(offers)
      .innerJoin(contracts, eq(contracts.offerId, offers.id))
      .innerJoin(projectAssignments, eq(projectAssignments.offerId, offers.id))
      .where(
        sql`${offers.status} = 'accepted' AND ${contracts.status} = 'signed'
        AND ${projectAssignments.status} = 'active'`,
      )
      .orderBy(offers.rateUnit);
    expect(staffed).toEqual([{ unit: 'case' }, { unit: 'task' }]);
  });

  it('creates the required minimum of every entity', async () => {
    const byRole = await db
      .select({ role: users.role, value: count() })
      .from(users)
      .groupBy(users.role);
    const evergreen = await db.select({ value: count() }).from(jobs).where(isNull(jobs.projectId));

    expect(summary).toMatchObject({ seeded: true, opsUsers: 2, experts: 12 });
    expect(byRole.find((row) => row.role === 'ops')?.value).toBe(2);
    expect(byRole.find((row) => row.role === 'expert')?.value).toBe(12);
    expect(await countRows(projects)).toBe(3);
    expect(await countRows(jobs)).toBe(5);
    expect(evergreen[0]?.value).toBe(1);
    expect(await countRows(assessments)).toBe(3);
    expect(await countRows(contractTemplates)).toBe(1);
  });

  it('has one assessment of each kind, each with a published version, and a published MSA', async () => {
    const published = await db
      .select({ kind: assessments.kind })
      .from(assessmentVersions)
      .innerJoin(assessments, eq(assessments.id, assessmentVersions.assessmentId))
      .where(sql`${assessmentVersions.publishedAt} IS NOT NULL`);
    const msa = await db
      .select({ key: contractTemplates.key, publishedAt: contractTemplateVersions.publishedAt })
      .from(contractTemplateVersions)
      .innerJoin(contractTemplates, eq(contractTemplates.id, contractTemplateVersions.templateId));

    expect(published.map((row) => row.kind).sort()).toEqual(['quiz', 'video_interview', 'written']);
    expect(msa).toHaveLength(1);
    expect(msa[0]?.key).toBe('msa');
    expect(msa[0]?.publishedAt).toBeInstanceOf(Date);
  });

  it('puts an expert at every application status', async () => {
    const rows = await db.selectDistinct({ status: applications.status }).from(applications);

    expect(rows.map((row) => row.status).sort()).toEqual([...APPLICATION_STATUSES].sort());
  });

  it('gives every application one step per job step, in a consistent order', async () => {
    const mismatched = await db.execute<{ id: string }>(sql`
      SELECT a.id
      FROM applications a
      WHERE (SELECT count(*) FROM job_steps js WHERE js.job_id = a.job_id)
         <> (SELECT count(*) FROM application_steps s WHERE s.application_id = a.id)
    `);
    // No step may be further along than a step before it.
    const outOfOrder = await db.execute<{ id: string }>(sql`
      SELECT s.id
      FROM application_steps s
      JOIN job_steps js ON js.id = s.job_step_id
      JOIN application_steps earlier ON earlier.application_id = s.application_id
      JOIN job_steps ejs ON ejs.id = earlier.job_step_id AND ejs.position < js.position
      WHERE s.status <> 'locked' AND earlier.status NOT IN ('passed', 'waived')
    `);

    expect(mismatched).toEqual([]);
    expect(outOfOrder).toEqual([]);
  });

  it('shows carry-over: a returning expert has an application whose steps were all carried over', async () => {
    const carried = await db
      .select({ applicationId: applicationSteps.applicationId, value: count() })
      .from(applicationSteps)
      .where(eq(applicationSteps.carriedOver, true))
      .groupBy(applicationSteps.applicationId);

    expect(carried).toHaveLength(1);
    expect(carried[0]?.value).toBe(5);
  });

  it('writes an event trail for every expert and flags the duplicate account', async () => {
    const withoutEvents = await db.execute<{ user_id: string }>(sql`
      SELECT p.user_id FROM expert_profiles p
      WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.expert_id = p.user_id)
    `);
    const duplicates = await db.execute<{ email_normalized: string; accounts: number }>(sql`
      SELECT email_normalized, count(*)::int AS accounts
      FROM users GROUP BY email_normalized HAVING count(*) > 1
    `);
    const signals = await db.select().from(integritySignals);
    const [eventCount] = await db.select({ value: count() }).from(events);

    expect(withoutEvents).toEqual([]);
    expect(duplicates).toEqual([{ email_normalized: 'faridhaddad@gmail.com', accounts: 2 }]);
    expect(signals.map((signal) => signal.kind).sort()).toEqual([
      'duplicate_email',
      'duplicate_phone',
    ]);
    expect(eventCount?.value).toBeGreaterThan(60);
  });

  it('fills the profile of every expert who got past the draft stage', async () => {
    const incomplete = await db
      .select({ userId: expertProfiles.userId })
      .from(expertProfiles)
      .innerJoin(applications, eq(applications.expertId, expertProfiles.userId))
      .where(
        sql`${applications.status} <> 'draft' AND (${expertProfiles.detailsCompletedAt} IS NULL OR cardinality(${expertProfiles.skills}) = 0 OR ${expertProfiles.cvFileId} IS NULL)`,
      );

    expect(incomplete).toEqual([]);
  });

  it('lets every seed account sign in with the given password', async () => {
    const accounts = await db.select({ email: users.email, hash: users.passwordHash }).from(users);
    const seeded = new Set<string>([...SEED_EMAILS.ops, ...SEED_EMAILS.experts]);
    const [first] = accounts;

    expect(accounts.map((account) => account.email).sort()).toEqual([...seeded].sort());
    expect(first?.hash.startsWith('$argon2id$')).toBe(true);
    expect(await verify(first?.hash ?? '', PASSWORD)).toBe(true);
    expect(await verify(first?.hash ?? '', 'wrong-password')).toBe(false);
  });

  it('does nothing when run a second time', async () => {
    const before = await countRows(users);

    const second = await seed(db, { password: PASSWORD });

    expect(second.seeded).toBe(false);
    expect(await countRows(users)).toBe(before);
  });

  it('can be wiped, migrated and seeded again (db:reset twice)', async () => {
    for (let run = 0; run < 2; run += 1) {
      await wipeDatabase(db);
      await runMigrations(db);
      const again = await seed(db, { password: PASSWORD });

      expect(again.seeded).toBe(true);
      expect(await countRows(users)).toBe(14);
    }
  });
});
