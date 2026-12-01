import { defineConfig } from '@playwright/test';
import { runSettings } from './runtime.js';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results/' + runSettings().id,
  reporter: 'list',
  captureGitInfo: { commit: false, diff: false },
  workers: 1,
  retries: 0,
  forbidOnly: true,
  failOnFlakyTests: true,
  timeout: 75_000,
  use: {
    browserName: 'chromium',
    channel: 'chromium',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] },
  },
});
