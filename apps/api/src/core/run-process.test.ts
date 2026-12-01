import { loadEnv } from '@aptura/config';
import { registerAdapter } from '@aptura/ports';
import { expect, it, vi } from 'vitest';
import { registerProviderStandIns } from '../testing/provider-stand-ins.js';
import { createDeps } from '../deps.js';
import { createProcessDeps } from './run-process.js';

it('allows registered production test adapters through API and worker startup validation', async () => {
  const identity = {
    createSession: () => Promise.reject(new Error('test only')),
    cleanup: () => Promise.resolve(),
    getResult: () => Promise.resolve({ status: 'pending' as const }),
  };
  const esign = {
    createEnvelope: () => Promise.reject(new Error('test only')),
    cleanup: () => Promise.resolve(),
    getStatus: () => Promise.resolve({ status: 'sent' as const }),
  };
  registerAdapter('identity', 'process-test-identity', () => identity, {
    productionApproved: true,
  });
  registerAdapter('esign', 'process-test-esign', () => esign, { productionApproved: true });
  registerProviderStandIns('process-test');
  const env = loadEnv({
    NODE_ENV: 'production',
    LLM_PROVIDER: 'process-test',
    EMBEDDING_PROVIDER: 'process-test',
    TRANSCRIPTION_PROVIDER: 'process-test',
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
  for (const service of ['api', 'worker'] as const) {
    const deps = createProcessDeps(service, () => createDeps(service, env));
    try {
      expect(await deps.ports.identity.getResult('reference')).toEqual({ status: 'pending' });
      expect(await deps.ports.esign.getStatus('reference')).toEqual({ status: 'sent' });
    } finally {
      await deps.db.$client.end();
    }
  }
});

it('omits provider values from dependency startup errors', () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exited');
  });
  try {
    expect(() =>
      createProcessDeps('worker', () => {
        const error = new Error('private-canary');
        error.name = 'IDENTITY_PROVIDER';
        throw error;
      }),
    ).toThrow('exited');
    expect(report.mock.calls).toEqual([
      ['worker startup failed: Dependency initialization failed for IDENTITY_PROVIDER'],
    ]);
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    exit.mockRestore();
    report.mockRestore();
  }
});
