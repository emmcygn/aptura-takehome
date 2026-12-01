import { writeSync } from 'node:fs';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './arguments.js';
import { Cleanup, RunnerError, reserveArtifacts, runSettings, within } from './runtime.js';
import { root, startProcess, startStack } from './serve.js';
import { Interrupts, ProcessGroups } from './teardown.js';

function reportFailure(error: unknown) {
  console.error(error instanceof RunnerError ? error.message : 'E2E runner failed');
  process.exitCode = 1;
}

async function run() {
  const { chrome, list, specs, args } = parseArgs(process.argv.slice(2));
  if (process.platform === 'win32') throw new RunnerError('E2E requires POSIX process groups');
  const suiteDir = await within('E2E spec directory', 5_000, () => realpath(join(root, 'e2e')));
  for (const spec of specs) {
    const path = await within('E2E spec path', 5_000, () => realpath(join(root, spec))).catch(
      () => {
        throw new RunnerError('E2E spec file does not exist');
      },
    );
    if (!path.startsWith(suiteDir + '/'))
      throw new RunnerError('E2E spec must resolve inside e2e/');
  }
  const settings = runSettings();
  const { id, resourceName, databaseName, outputDir } = settings;
  const buildRoot = join(tmpdir(), `aptura-e2e-${id}`);
  console.log(`E2E run ${id} (runner PID ${process.pid}, started ${new Date().toISOString()})`);
  if (!list) {
    console.log(
      `E2E queue: ${resourceName}\nE2E bucket: ${resourceName}\nE2E database: ${databaseName}`,
    );
    console.log(`E2E temporary directory: ${buildRoot}`);
  }
  console.log(`E2E artifact directory: ${outputDir}`);

  const groups = new ProcessGroups();
  const cleanup = new Cleanup();
  const interrupts = new Interrupts(groups, (remaining) => {
    writeSync(
      2,
      `E2E forced stop. Process groups still present: ${remaining.join(', ') || 'none'}. Check the printed resource names.\n`,
    );
    process.exit(130);
  });
  process.on('SIGINT', interrupts.interrupt);
  process.on('SIGTERM', interrupts.interrupt);

  let browserPid: number | undefined;
  try {
    await within('Temporary directory creation', 5_000, () => mkdir(buildRoot, { mode: 0o700 }));
    cleanup.add('temporary directory', () => rm(buildRoot, { recursive: true, force: true }));
    const emptyFile = join(buildRoot, 'aws-empty');
    await within('Empty AWS file creation', 5_000, () =>
      writeFile(emptyFile, '', { flag: 'wx', mode: 0o600 }),
    );
    const artifacts = await within(
      'Artifact directory reservation',
      5_000,
      () => reserveArtifacts(suiteDir, id),
      interrupts.signal,
    );
    if (!list)
      await startStack(
        settings,
        buildRoot,
        emptyFile,
        cleanup,
        groups,
        interrupts,
        () => browserPid,
      );
    interrupts.signal.throwIfAborted();
    const config = chrome ? 'playwright.chrome.config.ts' : 'playwright.config.ts';
    const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
    const browser = startProcess(
      groups,
      'Playwright',
      root,
      [cli, 'test', '--config', `e2e/${config}`, '--output', artifacts, ...args],
      { HOME: homedir(), TMPDIR: buildRoot },
      emptyFile,
      { inheritOutput: true },
    );
    browserPid = browser.pid;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(interrupts.signal.reason);
    interrupts.signal.addEventListener('abort', abort, { once: true });
    try {
      process.exitCode = await Promise.race([browser.exit, cancelled.promise]);
    } finally {
      interrupts.signal.removeEventListener('abort', abort);
    }
  } catch (error) {
    reportFailure(error);
  } finally {
    // Stop Playwright before bringing down its services.
    interrupts.finish('E2E teardown');
    if (browserPid !== undefined) await groups.stop(browserPid).catch(reportFailure);
    await groups.stopAll().catch(reportFailure);
    await cleanup.run().catch(reportFailure);
    const remaining = groups.remaining();
    if (remaining.length)
      console.error(`E2E process groups still present: ${remaining.join(', ')}`);
    groups.releaseRemaining();
    process.removeListener('SIGINT', interrupts.interrupt);
    process.removeListener('SIGTERM', interrupts.interrupt);
  }
}

await run().catch(reportFailure);
