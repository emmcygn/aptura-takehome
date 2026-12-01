import { defineConfig } from 'vitest/config';

// Opt-in: only the blob and queue contract suites, against real AWS.
// Launched by `pnpm test:aws` (scripts/test-aws.mjs); never part of `pnpm test`.
export default defineConfig({
  test: {
    include: ['src/blob.contract.test.ts', 'src/queue.contract.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
