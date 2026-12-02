import { createHash } from 'node:crypto';
import { loadEnv } from '@aptura/config';
import { FakeEmbedding } from '@aptura/ports';
import { describe, expect, it } from 'vitest';
import { assertDemoSeedAllowed, demoAllowed, runAsDemo } from './demo.js';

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
const local = loadEnv({ ...base, NODE_ENV: 'development' });

describe('demo checks for practice, fake pages and demo data', () => {
  it('keep refusing in production without the demo ID', () => {
    expect(demoAllowed(production)).toBe(false);
    expect(() => assertDemoSeedAllowed(production)).toThrow();
    expect(() => runAsDemo(production, () => new FakeEmbedding(production))).toThrow();
  });

  it('allow the approved demo and local development, and nothing else', () => {
    expect(demoAllowed(demo)).toBe(true);
    expect(demoAllowed(local)).toBe(true);
    expect(demoAllowed({ ...demo, IDENTITY_PROVIDER: 'other' })).toBe(false);
    expect(runAsDemo(demo, () => new FakeEmbedding(demo))).toBeInstanceOf(FakeEmbedding);
  });

  it('only let the demo seed run on the approved demo', () => {
    expect(() => assertDemoSeedAllowed(demo)).not.toThrow();
    expect(() => assertDemoSeedAllowed(local)).toThrow();
  });
});
