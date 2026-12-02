import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from './client.js';
import { newId } from './ids.js';
import {
  contactSuppressions,
  outreachEnrollments,
  outreachTemplates,
  prospectMerges,
  prospectReviewPairs,
  prospects,
  prospectSourceRecords,
  prospectSources,
} from './schema/index.js';
import { makeUser, rejectionOf, SQLSTATE } from './testing/fixtures.js';
import { createTestDatabase, loadTestEnv, type TestDatabase } from './testing/index.js';

let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(loadTestEnv().DATABASE_URL);
  db = createDb(database.url);
  await db.insert(outreachTemplates).values({
    key: 'outreach.first_touch',
    version: 1,
    subject: 'Hello',
    body: 'Hi {{first_name}}',
  });
});

afterAll(async () => {
  await db?.$client.end();
  await database?.drop();
});

async function prospect(fields: Partial<typeof prospects.$inferInsert> = {}) {
  const [row] = await db
    .insert(prospects)
    .values({ displayName: 'Dr. Lena Ortiz', ...fields })
    .returning();
  if (!row) throw new Error('no prospect');
  return row;
}

async function source() {
  const [row] = await db
    .insert(prospectSources)
    .values({ kind: 'conference_list', label: 'Conference speakers 2026' })
    .returning();
  if (!row) throw new Error('no source');
  return row;
}

describe('prospects', () => {
  it('cannot merge into itself, and a converted prospect must name its expert', async () => {
    const lena = await prospect();
    expect(
      await rejectionOf(
        db.update(prospects).set({ mergedInto: lena.id }).where(eq(prospects.id, lena.id)),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'prospects_not_self_merged_check' });
    expect(
      await rejectionOf(
        db.update(prospects).set({ status: 'converted' }).where(eq(prospects.id, lena.id)),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'prospects_converted_check' });
  });

  it('links one expert to at most one prospect', async () => {
    const expert = await makeUser(db, 'expert');
    const linked = {
      status: 'converted' as const,
      expertUserId: expert.id,
      convertedAt: new Date(),
    };
    await prospect(linked);
    expect(await rejectionOf(prospect(linked))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'prospects_expert_user_unique',
    });
  });

  it('can never be deleted while a source record, merge or enrollment points at it', async () => {
    const from = await prospect();
    const to = await prospect();
    const src = await source();
    await db.insert(prospectSourceRecords).values({
      sourceId: src.id,
      sourceKey: 'row-1',
      raw: { name: 'Lena Ortiz' },
      personId: from.id,
    });
    await db
      .insert(prospectMerges)
      .values({ fromId: from.id, toId: to.id, rule: 'exact_email', score: 1 });
    expect((await rejectionOf(db.delete(prospects).where(eq(prospects.id, from.id)))).code).toBe(
      SQLSTATE.foreignKeyViolation,
    );
    expect((await rejectionOf(db.delete(prospects).where(eq(prospects.id, to.id)))).code).toBe(
      SQLSTATE.foreignKeyViolation,
    );
  });
});

describe('merge log', () => {
  it('records each prospect merging at most once, never into itself', async () => {
    const a = await prospect();
    const b = await prospect();
    const c = await prospect();
    await db
      .insert(prospectMerges)
      .values({ fromId: a.id, toId: b.id, rule: 'fuzzy_score', score: 0.95 });
    expect(
      await rejectionOf(
        db.insert(prospectMerges).values({ fromId: a.id, toId: c.id, rule: 'exact_npi', score: 1 }),
      ),
    ).toEqual({ code: SQLSTATE.uniqueViolation, constraint: 'prospect_merges_from_unique' });
    expect(
      await rejectionOf(
        db.insert(prospectMerges).values({ fromId: c.id, toId: c.id, rule: 'manual', score: 1 }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'prospect_merges_distinct_check' });
    expect(
      await rejectionOf(
        db
          .insert(prospectMerges)
          .values({ fromId: c.id, toId: a.id, rule: 'guess' as 'manual', score: 1 }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'prospect_merges_rule_check' });
  });

  it('keeps one review pair per two prospects, in a fixed order', async () => {
    const [low, high] = [await prospect(), await prospect()].sort((x, y) =>
      x.id < y.id ? -1 : 1,
    ) as [typeof prospects.$inferSelect, typeof prospects.$inferSelect];
    await db
      .insert(prospectReviewPairs)
      .values({ prospectA: low.id, prospectB: high.id, score: 0.8 });
    expect(
      (
        await rejectionOf(
          db
            .insert(prospectReviewPairs)
            .values({ prospectA: low.id, prospectB: high.id, score: 0.81 }),
        )
      ).code,
    ).toBe(SQLSTATE.uniqueViolation);
    expect(
      await rejectionOf(
        db
          .insert(prospectReviewPairs)
          .values({ prospectA: high.id, prospectB: low.id, score: 0.8 }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'prospect_review_pairs_order_check' });
  });
});

describe('source records', () => {
  it('saves a row from a source once, with checked keys', async () => {
    const person = await prospect();
    const src = await source();
    const row = { sourceId: src.id, sourceKey: 'speaker-7', raw: {}, personId: person.id };
    await db.insert(prospectSourceRecords).values(row);
    expect(await rejectionOf(db.insert(prospectSourceRecords).values(row))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'prospect_source_records_source_key_unique',
    });
    for (const [field, value, constraint] of [
      ['npi', '12345', 'prospect_source_records_npi_check'],
      ['orcid', '0000-0001', 'prospect_source_records_orcid_check'],
      ['phoneE164', '4155550134', 'prospect_source_records_phone_check'],
    ] as const) {
      expect(
        await rejectionOf(
          db.insert(prospectSourceRecords).values({ ...row, sourceKey: newId(), [field]: value }),
        ),
      ).toEqual({ code: SQLSTATE.checkViolation, constraint });
    }
  });

  it('finds candidate names with pg_trgm', async () => {
    const result = await db.execute<{ similar: boolean }>(
      sql`SELECT similarity('robert chen', 'robert chen md') > 0.3 AS similar`,
    );
    expect(result[0]?.similar).toBe(true);
  });
});

describe('outreach', () => {
  it('enrolls a person once per campaign and stores only a token hash', async () => {
    const person = await prospect();
    const enrollment = {
      prospectId: person.id,
      campaign: 'Oncology Q4',
      templateKey: 'outreach.first_touch',
      templateVersion: 1,
    };
    await db.insert(outreachEnrollments).values(enrollment);
    expect(await rejectionOf(db.insert(outreachEnrollments).values(enrollment))).toEqual({
      code: SQLSTATE.uniqueViolation,
      constraint: 'outreach_enrollments_prospect_campaign_unique',
    });
    expect(
      await rejectionOf(
        db
          .insert(outreachEnrollments)
          .values({ ...enrollment, campaign: 'Other', inviteTokenHash: 'raw-token' }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'outreach_enrollments_token_check' });
    expect(
      await rejectionOf(
        db
          .insert(outreachEnrollments)
          .values({ ...enrollment, campaign: 'Third', state: 'stopped' }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'outreach_enrollments_stop_check' });
  });

  it('suppresses by email hash or by prospect, once each', async () => {
    const hash = 'a'.repeat(64);
    await db.insert(contactSuppressions).values({ emailHash: hash, reason: 'unsubscribed' });
    expect(
      (
        await rejectionOf(
          db.insert(contactSuppressions).values({ emailHash: hash, reason: 'manual' }),
        )
      ).code,
    ).toBe(SQLSTATE.uniqueViolation);
    expect(await rejectionOf(db.insert(contactSuppressions).values({ reason: 'manual' }))).toEqual({
      code: SQLSTATE.checkViolation,
      constraint: 'contact_suppressions_target_check',
    });
    expect(
      await rejectionOf(
        db.insert(contactSuppressions).values({ emailHash: 'lena@example.com', reason: 'manual' }),
      ),
    ).toEqual({ code: SQLSTATE.checkViolation, constraint: 'contact_suppressions_hash_check' });
  });
});
