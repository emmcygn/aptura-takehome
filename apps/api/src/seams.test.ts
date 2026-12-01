import { loadEnv } from '@aptura/config';
import { assessmentResults } from '@aptura/db';
import { expect, it } from 'vitest';
import { createDeps } from './deps.js';

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://test:test@database.test/test?sslmode=disable',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'test-bucket',
  SQS_QUEUE_URL: 'https://queue.example.test',
  SMTP_URL: 'smtp://mail.example.test',
  EMAIL_FROM: 'test@example.test',
  API_URL: 'https://api.example.test',
  EXPERT_APP_URL: 'https://expert.example.test',
  OPS_APP_URL: 'https://ops.example.test',
  SESSION_SECRET: 'test session secret at least 32 characters',
  SEED_PASSWORD: 'test seed password',
});

it.each(['api', 'worker'] as const)(
  'exposes the database assessment results reader in the %s',
  async (service) => {
    const { db, seams } = createDeps(service, env);
    try {
      expect(seams.assessmentResults).toBe(assessmentResults);
    } finally {
      await db.$client.end();
    }
  },
);
