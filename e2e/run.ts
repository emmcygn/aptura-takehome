import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const config = args.includes('--chrome') ? 'playwright.chrome.config.ts' : 'playwright.config.ts';
const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
const child = spawn(
  process.execPath,
  [cli, 'test', '--config', `e2e/${config}`, ...args.filter((arg) => arg !== '--chrome')],
  {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    // Playwright uses the user's home to locate its Chromium cache. The browser
    // gets a temporary profile and none of the shell's provider or AWS settings.
    env: { HOME: homedir() },
    detached: process.platform !== 'win32',
    stdio: 'inherit',
  },
);

let interrupted = false;
function interrupt() {
  if (interrupted) return;
  interrupted = true;
  child.kill('SIGINT');
}

process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
child.once('error', () => {
  console.error('Could not start Playwright');
  process.exitCode = 1;
});
child.once('close', (code) => {
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
  process.exitCode = code ?? 1;
});
