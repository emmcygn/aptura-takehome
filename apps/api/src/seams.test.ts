import { loadEnv } from '@aptura/config';
import { assessmentResults } from '@aptura/db';
import { expect, it, vi } from 'vitest';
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

it.each(['api', 'worker'] as const)(
  'exposes staffing in the %s and rejects malformed input before using the database',
  async (service) => {
    const { db, seams } = createDeps(service, env);
    const transaction = vi.spyOn(db, 'transaction');
    const id = '00000000-0000-4000-8000-abcdef000001';
    const terms = {
      rateMinor: 1000,
      currency: 'GBP',
      rateUnit: 'task',
      hoursPerWeek: null,
      startsOn: null,
    } as const;
    const expected = { applicationId: id, consentId: id, terms };
    try {
      const { staffing } = seams;
      expect(staffing).toBeDefined();
      const scope = { actorId: id, projectId: id };
      const actions = { ...scope, expertId: id };
      for (const expertIds of [
        Array.from(
          { length: 101 },
          (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        ),
        [id, id.toUpperCase()],
        ['invalid'],
      ]) {
        await expect(staffing.check({ ...scope, expertIds })).rejects.toMatchObject({
          reason: 'invalid_input',
          code: 'BAD_REQUEST',
        });
      }
      await expect(
        staffing.assign({
          ...actions,
          expected: { ...expected, terms: { ...terms, hoursPerWeek: 0 } },
          override: null,
        }),
      ).rejects.toMatchObject({ reason: 'invalid_input', code: 'BAD_REQUEST' });
      await expect(
        staffing.invite({
          ...actions,
          expectedApplicationId: id,
          terms: { ...terms, currency: 'invalid', message: null, expiresInDays: 7 },
        }),
      ).rejects.toMatchObject({ reason: 'invalid_input', code: 'BAD_REQUEST' });
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
      await db.$client.end();
    }
  },
);
