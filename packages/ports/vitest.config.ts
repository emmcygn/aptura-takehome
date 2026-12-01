import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // A shell that exports this flag must never point a normal run at real AWS.
    // Only vitest.aws.config.ts (`pnpm test:aws`) may use it.
    env: { APTURA_AWS_TEST: '0' },
    // Contract tests talk to MinIO, ElasticMQ and Mailpit; the DLQ test waits
    // for five real redeliveries.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
