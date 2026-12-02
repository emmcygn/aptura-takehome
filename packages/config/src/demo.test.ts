import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { demoDeploymentId, isApprovedDemo } from './demo.js';
import { loadEnv } from './env.js';

const expert = 'https://d1111111111111.cloudfront.net';
const ops = 'https://d2222222222222.cloudfront.net';
const bucket = 'demo-uploads-bucket';
const queue = 'https://sqs.us-east-1.amazonaws.com/000000000000/demo-jobs';

/** The same example the release script's test uses. */
export const DEMO_EXAMPLE_ID = createHash('sha256')
  .update(`${expert}\n${ops}\n${bucket}\n${queue}\n`)
  .digest('hex');

const demo = {
  NODE_ENV: 'production',
  DEMO_DEPLOYMENT_ID: DEMO_EXAMPLE_ID,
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
} as const;

describe('demo deployment switch', () => {
  it('works out the ID from the four values', () => {
    expect(
      demoDeploymentId({
        EXPERT_APP_URL: expert,
        OPS_APP_URL: ops,
        S3_BUCKET: bucket,
        SQS_QUEUE_URL: queue,
      }),
    ).toBe(DEMO_EXAMPLE_ID);
  });

  it('accepts only the exact demo settings', () => {
    expect(isApprovedDemo(loadEnv(demo))).toBe(true);
  });

  it('is off by default, and production without it is not a demo', () => {
    const production: Record<string, string> = { ...demo };
    delete production['DEMO_DEPLOYMENT_ID'];
    // Settings still load. The ports package then refuses the fakes (see its demo test).
    expect(isApprovedDemo(loadEnv(production))).toBe(false);
    const real = {
      ...production,
      LLM_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'k',
    };
    expect(isApprovedDemo(loadEnv(real as never))).toBe(false);
    expect(isApprovedDemo(loadEnv({ ...demo, DEMO_DEPLOYMENT_ID: '' }) as never)).toBe(false);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ['development', { NODE_ENV: 'development' }],
    ['test', { NODE_ENV: 'test' }],
    ['a wrong ID', { DEMO_DEPLOYMENT_ID: 'a'.repeat(64) }],
    ['an uppercase ID', { DEMO_DEPLOYMENT_ID: DEMO_EXAMPLE_ID.toUpperCase() }],
    ['a short ID', { DEMO_DEPLOYMENT_ID: 'abc' }],
    ['another bucket', { S3_BUCKET: 'other-bucket' }],
    ['another queue', { SQS_QUEUE_URL: `${queue}-2` }],
    ['a real provider', { IDENTITY_PROVIDER: 'onfido' }],
    ['an API key', { ANTHROPIC_API_KEY: 'k' }],
    ['a storage endpoint', { S3_ENDPOINT: 'http://localhost:9000' }],
    ['a queue endpoint', { SQS_ENDPOINT: 'http://localhost:9324' }],
    ['static storage keys', { S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 'b' }],
    ['CV parsing', { CV_PARSING: 'anthropic' }],
    ['an HTTP site', { EXPERT_APP_URL: expert.replace('https', 'http') }],
    ['a site that is not CloudFront', { OPS_APP_URL: 'https://ops.example.com' }],
    ['the same site twice', { OPS_APP_URL: expert }],
    ['another API address', { API_URL: `${ops}/api` }],
  ])('refuses to start with %s', (_name, change) => {
    expect(() => loadEnv({ ...demo, ...change })).toThrow(/DEMO_DEPLOYMENT_ID/);
  });

  it('never trusts an object that skipped loadEnv', () => {
    const parsed = loadEnv(demo);
    expect(isApprovedDemo({ ...parsed, IDENTITY_PROVIDER: 'onfido' })).toBe(false);
    expect(isApprovedDemo({ ...parsed, S3_BUCKET: 'other' })).toBe(false);
  });
});
