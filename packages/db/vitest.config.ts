import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Creating and dropping databases is slow on a busy server. Lock helpers give up
    // after 10-12 seconds, so these limits let their clearer errors show first.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ['./src/testing/global-setup.ts'],
  },
});
