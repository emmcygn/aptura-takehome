import { loadEnv, type Env } from '@aptura/config';

/** Env for tests: the local docker services from `.env.example`. */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://aptura:aptura@localhost:5433/aptura',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'aptura-local',
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    SQS_ENDPOINT: 'http://localhost:9324',
    SQS_QUEUE_URL: 'http://localhost:9324/000000000000/aptura-jobs',
    SMTP_URL: 'smtp://localhost:1025',
    EMAIL_FROM: 'Aptura <no-reply@aptura.local>',
    API_URL: 'http://localhost:4000',
    EXPERT_APP_URL: 'http://localhost:5173',
    OPS_APP_URL: 'http://localhost:5174',
    SESSION_SECRET: 'dev-only-session-secret-change-me-0123456789',
    SEED_PASSWORD: 'aptura-dev-password',
    ...overrides,
  });
}

export const MAILPIT_API_URL = 'http://localhost:8025';

export const AWS_TEST_REGION = 'eu-west-2';
/** The test IAM user may only touch queues whose name starts with this. */
export const AWS_TEST_QUEUE_PREFIX = 'aptura-test-';

/** True when `pnpm test:aws` launched this run. Contract suites then target real AWS only. */
export const AWS_TARGET = process.env.APTURA_AWS_TEST === '1';

/**
 * Env for real AWS: no endpoint and no static keys, so the SDK uses its
 * default credential chain (honours AWS_PROFILE). `SQS_QUEUE_URL` is a
 * placeholder; each test passes the URL of the queue it created.
 */
export function awsTestEnv(overrides: Record<string, string> = {}): Env {
  const region = process.env.AWS_REGION ?? AWS_TEST_REGION;
  return testEnv({
    S3_ENDPOINT: '',
    S3_REGION: region,
    // `pnpm test:aws` refuses to start without it. Other runs never use this
    // value, and AWS doesn't allow a bucket with this name.
    S3_BUCKET: process.env.APTURA_AWS_TEST_BUCKET ?? 'UNSET_TEST_BUCKET',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    SQS_ENDPOINT: '',
    SQS_REGION: region,
    SQS_QUEUE_URL: `https://sqs.${region}.amazonaws.com/000000000000/${AWS_TEST_QUEUE_PREFIX}placeholder`,
    ...overrides,
  });
}
