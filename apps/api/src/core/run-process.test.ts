import { loadEnv } from '@aptura/config';
import { buildContainer, registerAdapter } from '@aptura/ports';
import { expect, it, vi } from 'vitest';
import { assertHostedProviders, createProcessDeps } from './run-process.js';

it.each(['IDENTITY_PROVIDER', 'ESIGN_PROVIDER'] as const)(
  'rejects a fake hosted %s while allowing local development',
  (setting) => {
    const selected = { IDENTITY_PROVIDER: 'registered-test', ESIGN_PROVIDER: 'registered-test' };
    selected[setting] = 'fake';
    expect(() => assertHostedProviders({ ...selected, NODE_ENV: 'production' })).toThrow(setting);
    expect(() => assertHostedProviders({ ...selected, NODE_ENV: 'development' })).not.toThrow();
  },
);

it('allows registered production test adapters through startup validation', () => {
  const identity = {
    createSession: () => Promise.reject(new Error('test only')),
    getResult: () => Promise.resolve({ status: 'pending' as const }),
  };
  const esign = {
    createEnvelope: () => Promise.reject(new Error('test only')),
    getStatus: () => Promise.resolve({ status: 'sent' as const }),
  };
  registerAdapter('identity', 'process-test-identity', () => identity);
  registerAdapter('esign', 'process-test-esign', () => esign);
  const env = loadEnv({
    NODE_ENV: 'production',
    IDENTITY_PROVIDER: 'process-test-identity',
    ESIGN_PROVIDER: 'process-test-esign',
    DATABASE_URL: 'postgres://unit:test@localhost/unit',
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'unit-test',
    SQS_QUEUE_URL: 'https://queue.example.test',
    SMTP_URL: 'smtp://mail.example.test',
    EMAIL_FROM: 'test@example.test',
    API_URL: 'https://api.example.test',
    EXPERT_APP_URL: 'https://expert.example.test',
    OPS_APP_URL: 'https://ops.example.test',
    SESSION_SECRET: 'unit-test-only-value-000000000000000',
    SEED_PASSWORD: 'unit-testing-only',
  });
  assertHostedProviders(env);
  expect(
    buildContainer(env, { logger: { warn: () => undefined, error: () => undefined } }),
  ).toMatchObject({ identity, esign });
});

it('omits provider values from dependency startup errors', () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exited');
  });
  try {
    expect(() =>
      createProcessDeps(() => {
        throw new Error('IDENTITY_PROVIDER="private-canary" is not registered');
      }),
    ).toThrow('exited');
    expect(report.mock.calls).toEqual([['Dependency initialization failed for IDENTITY_PROVIDER']]);
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    exit.mockRestore();
    report.mockRestore();
  }
});
