import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // These start real processes.
    testTimeout: 60_000,
  },
});
