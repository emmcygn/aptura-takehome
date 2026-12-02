import { createHash } from 'node:crypto';
import { loadEnv } from '@aptura/config';
import type { Db } from '@aptura/db';
import { describe, expect, it } from 'vitest';
import { fakeProvider } from './provider.js';

// The same checked settings as the AWS demo (see core/demo.test.ts).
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
const id = createHash('sha256').update(`${expert}\n${ops}\n${bucket}\n${queue}\n`).digest('hex');
const demo = loadEnv({ ...base, DEMO_DEPLOYMENT_ID: id });
const production = loadEnv(base);

// Making the hosted-page link touches no table, so no database is needed.
const noDb = () => ({}) as Db;
const link = { recipientRef: 'fake-rcp-1', returnUrl: `${expert}/onboarding` };

describe('fake payout provider on the AWS demo', () => {
  // Review comment: "clicking add bank details returns 'something went wrong'" (/onboarding).
  it('gives the bank-details link on the approved demo', async () => {
    const url = await fakeProvider({ db: noDb(), env: demo }).recipientOnboardingUrl(link);
    expect(url).toBe(
      `${expert}/fake/payouts/fake-rcp-1?return=${encodeURIComponent(`${expert}/onboarding`)}`,
    );
  });

  it('still refuses in real production', async () => {
    await expect(
      (async () => fakeProvider({ db: noDb(), env: production }).recipientOnboardingUrl(link))(),
    ).rejects.toThrow(/disabled in production/);
  });

  it('keeps plain values readable', () => {
    expect(fakeProvider({ db: noDb(), env: demo }).provider).toBe('fake');
  });
});
