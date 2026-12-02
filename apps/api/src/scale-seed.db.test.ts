import { createHash } from 'node:crypto';
import { loadEnv } from '@aptura/config';
import { users, type Db } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  assertScaleSeedAllowed,
  parseCount,
  scaleCounts,
  scaleEmail,
  seedScale,
} from './scale-seed-data.js';
import { useTestDatabase } from './testing/database.js';

const database = useTestDatabase();
let db: Db;

beforeAll(async () => {
  db = database.db;
  await seed(db, { password: 'scale-seed-test' });
}, 120_000);

async function coreFingerprint() {
  const [row] = await db.execute<{ n: number; latest: string }>(sql`
    SELECT count(*)::int AS n, max(updated_at)::text AS latest
    FROM users WHERE email NOT LIKE 'scale-%@example.com'
  `);
  return row;
}

describe('scale seed', () => {
  it('adds the asked-for experts, staffing, payout setup and prospects', async () => {
    const before = await coreFingerprint();
    const summary = await seedScale(db, { count: 40, prospects: 30 });
    expect(summary.expertsAdded).toBe(40);
    expect(summary.assignmentsAdded).toBe(20);
    expect(summary.payoutProfilesAdded).toBeGreaterThan(10);
    expect(summary.prospectRowsAdded).toBe(30);
    expect(await scaleCounts(db)).toEqual({
      experts: 40,
      assignments: 20,
      profiles: summary.payoutProfilesAdded,
    });

    const [spread] = await db.execute<{
      domains: number;
      countries: number;
      attempts: number;
      reviews: number;
      paid: number;
    }>(sql`
      SELECT
        (SELECT count(DISTINCT ep.domains[1])::int FROM expert_profiles ep JOIN users u ON u.id = ep.user_id
          WHERE u.email LIKE 'scale-%') AS domains,
        (SELECT count(DISTINCT ep.country_code)::int FROM expert_profiles ep JOIN users u ON u.id = ep.user_id
          WHERE u.email LIKE 'scale-%') AS countries,
        (SELECT count(*)::int FROM assessment_attempts a JOIN users u ON u.id = a.expert_id
          WHERE u.email LIKE 'scale-%') AS attempts,
        (SELECT count(*)::int FROM assignment_quality_reviews r
          JOIN project_assignments pa ON pa.id = r.assignment_id
          JOIN users u ON u.id = pa.expert_id WHERE u.email LIKE 'scale-%') AS reviews,
        (SELECT count(*)::int FROM payouts p JOIN users u ON u.id = p.expert_user_id
          WHERE u.email LIKE 'scale-%') AS paid
    `);
    expect(spread?.domains).toBe(3);
    expect(spread?.countries).toBeGreaterThan(5);
    expect(spread?.attempts).toBeGreaterThan(20);
    expect(spread?.reviews).toBeGreaterThan(0);
    expect(spread?.paid).toBeGreaterThan(0);
    // Duplicates were merged by the dedup job, so fewer people than rows.
    const [people] = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM prospect_source_records r
      JOIN prospect_sources s ON s.id = r.source_id
      JOIN prospects p ON p.id = r.person_id
      WHERE s.label = 'Scale seed: made-up directory' AND p.merged_into IS NULL
    `);
    expect(people?.n).toBeLessThan(30);
    // The core seed's accounts are untouched.
    expect(await coreFingerprint()).toEqual(before);
  }, 120_000);

  it('adds nothing on a repeat run, and only the missing numbers on a bigger one', async () => {
    const again = await seedScale(db, { count: 40, prospects: 30 });
    expect(again).toEqual({
      expertsAdded: 0,
      assignmentsAdded: 0,
      payoutProfilesAdded: 0,
      prospectRowsAdded: 0,
    });
    const more = await seedScale(db, { count: 42, prospects: 30 });
    expect(more.expertsAdded).toBe(2);
    const emails = await db
      .select({ email: users.email })
      .from(users)
      .where(sql`email = ${scaleEmail(42)}`);
    expect(emails).toHaveLength(1);
  }, 120_000);

  it('refuses production outside the approved demo, and bad counts', () => {
    const expert = 'https://d1111111111111.cloudfront.net';
    const ops = 'https://d2222222222222.cloudfront.net';
    const bucket = 'demo-uploads-bucket';
    const queue = 'https://sqs.us-east-1.amazonaws.com/000000000000/demo-jobs';
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://user:pass@db.test/aptura',
      S3_REGION: 'us-east-1',
      S3_BUCKET: bucket,
      SQS_QUEUE_URL: queue,
      SMTP_URL: 'smtps://mail.invalid:465',
      EMAIL_FROM: 'demo@example.invalid',
      API_URL: `${expert}/api`,
      EXPERT_APP_URL: expert,
      OPS_APP_URL: ops,
      SESSION_SECRET: 'x'.repeat(64),
      SEED_PASSWORD: 'not-used',
      LLM_PROVIDER: 'fake',
      EMBEDDING_PROVIDER: 'fake',
      IDENTITY_PROVIDER: 'fake',
      ESIGN_PROVIDER: 'fake',
      TRANSCRIPTION_PROVIDER: 'fake',
    };
    const id = createHash('sha256')
      .update(`${expert}\n${ops}\n${bucket}\n${queue}\n`)
      .digest('hex');
    expect(() => assertScaleSeedAllowed(loadEnv(base))).toThrow(/only locally/);
    expect(() =>
      assertScaleSeedAllowed(loadEnv({ ...base, DEMO_DEPLOYMENT_ID: id })),
    ).not.toThrow();
    expect(() =>
      assertScaleSeedAllowed(loadEnv({ ...base, NODE_ENV: 'development' })),
    ).not.toThrow();
    expect(parseCount(['--count', '500'])).toBe(500);
    expect(parseCount(['--count=80'])).toBe(80);
    expect(() => parseCount(['--count', '80000'])).toThrow();
  });
});
