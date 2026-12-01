import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Real Postgres, MinIO and ElasticMQ, and real argon2 hashing.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
