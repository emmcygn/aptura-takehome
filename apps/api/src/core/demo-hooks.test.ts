import type { Db } from '@aptura/db';
import { expect, it, vi } from 'vitest';
import { runDemoHooks } from './demo-hooks.js';

const cv = {
  fileId: '018fc1b0-7c01-71d0-8000-000000000001',
  bytes: new Uint8Array([1]),
  contentType: 'text/plain',
};
const db = {} as Db;

it('collects all bytes before materializing and runs after-core hooks in order', async () => {
  const order: string[] = [];
  await runDemoHooks(
    db,
    [
      {
        name: 'test.first',
        cvContents: async () => {
          order.push('first CV');
          return [cv];
        },
        afterCoreSeed: async () => {
          order.push('first after');
        },
      },
      {
        name: 'test.second',
        cvContents: async () => {
          order.push('second CV');
          return [];
        },
        afterCoreSeed: async () => {
          order.push('second after');
        },
      },
    ],
    async (entry) => {
      expect(entry).toEqual(cv);
      order.push('materialize');
    },
  );
  expect(order).toEqual(['first CV', 'second CV', 'materialize', 'first after', 'second after']);
});

it('rejects duplicate CV reservations before writing and sanitizes hook failures', async () => {
  const write = vi.fn();
  const after = vi.fn();
  await expect(
    runDemoHooks(
      db,
      [
        { name: 'test.first', cvContents: async () => [cv], afterCoreSeed: after },
        { name: 'test.second', cvContents: async () => [cv] },
      ],
      write,
    ),
  ).rejects.toThrow('Duplicate demo CV reservation');
  await expect(
    runDemoHooks(
      db,
      [
        {
          name: 'test.first',
          cvContents: async () => {
            throw new Error('private');
          },
          afterCoreSeed: after,
        },
      ],
      write,
    ),
  ).rejects.toThrow(/^Demo CV hook failed \(test\.first\)$/);
  expect(write).not.toHaveBeenCalled();
  expect(after).not.toHaveBeenCalled();
});

it('refuses production before creating its blob adapter or touching the database', async () => {
  const { materializeLocalDemo } = await import('../reset.js');
  const { loadEnv } = await import('@aptura/config');
  const env = loadEnv({
    NODE_ENV: 'production',
    DATABASE_URL: 'invalid-local-test-value',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'reset-test',
    SQS_QUEUE_URL: 'https://queue.example.test',
    SMTP_URL: 'smtp://mail.example.test',
    EMAIL_FROM: 'reset@example.test',
    API_URL: 'https://api.example.test',
    EXPERT_APP_URL: 'https://expert.example.test',
    OPS_APP_URL: 'https://ops.example.test',
    SESSION_SECRET: 'local-reset-unit-test-value-00000000',
    SEED_PASSWORD: 'test-only',
    LLM_PROVIDER: 'test',
    EMBEDDING_PROVIDER: 'test',
    TRANSCRIPTION_PROVIDER: 'test',
    IDENTITY_PROVIDER: 'test',
    ESIGN_PROVIDER: 'test',
  });
  const createBlob = vi.fn();
  const select = vi.fn();
  await expect(materializeLocalDemo({ select } as unknown as Db, env, createBlob)).rejects.toThrow(
    'Reset is disabled in production',
  );
  expect(createBlob).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
});

it('fails a seed hook without running later hooks or returning success', async () => {
  const later = vi.fn();
  await expect(
    runDemoHooks(
      db,
      [
        {
          name: 'test.failed',
          afterCoreSeed: async () => {
            throw new Error('private');
          },
        },
        { name: 'test.later', afterCoreSeed: later },
      ],
      vi.fn(),
    ),
  ).rejects.toThrow(/^Demo seed hook failed \(test\.failed\)$/);
  expect(later).not.toHaveBeenCalled();
});
