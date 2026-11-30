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
