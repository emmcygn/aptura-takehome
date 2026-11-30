import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Contract tests talk to MinIO, ElasticMQ and Mailpit; the DLQ test waits
    // for five real redeliveries.
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
