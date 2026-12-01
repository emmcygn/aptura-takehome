import { writeSync } from 'node:fs';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './arguments.js';
import { Cleanup, RunnerError, reserveArtifacts, runSettings, within } from './runtime.js';
import { root, startProcess, startStack } from './serve.js';
import { Interrupts, ProcessGroups } from './teardown.js';

const playwrightRunLimit = 10 * 60_000;
const playwrightListLimit = 30_000;
const playwrightStopGrace = 5_000;

function reportFailure(error: unknown) {
  console.error(error instanceof RunnerError ? error.message : 'E2E runner failed');
  process.exitCode = 1;
}

async function run() {
  const { chrome, list, specs, args } = parseArgs(process.argv.slice(2));
  if (process.platform === 'win32') throw new RunnerError('E2E requires POSIX process groups');
  const suiteDir = await within('E2E spec directory', 5_000, () => realpath(join(root, 'e2e')));
  const specFilters: string[] = [];
  for (const spec of specs) {
    const path = join(suiteDir, spec.slice('e2e/'.length));
    const resolved = await within('E2E spec path', 5_000, () => realpath(path)).catch(() => {
      throw new RunnerError('E2E spec file does not exist');
    });
    if (!resolved.startsWith(suiteDir + '/'))
      throw new RunnerError('E2E spec must resolve inside e2e/');
    // Playwright treats /pattern/ as a case-sensitive regex when no flags are given.
    specFilters.push(`/^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$/`);
  }
  const settings = runSettings();
  const { id, resourceName, databaseName, outputDir } = settings;
  const buildRoot = join(tmpdir(), `aptura-e2e-${id}`);
  console.log(`E2E run ${id} (runner PID ${process.pid}, started ${new Date().toISOString()})`);
  if (!list) {
    console.log(
      `E2E queue: ${resourceName}\nE2E bucket: ${resourceName}\nE2E database: ${databaseName}`,
    );
  }
  console.log(`E2E temporary directory: ${buildRoot}`);
  console.log(`E2E artifact directory: ${outputDir}`);

  const groups = new ProcessGroups();
  const cleanup = new Cleanup();
  const removeBuildRoot = () => rm(buildRoot, { recursive: true, force: true });
  const browserHint = `Use ps -axo pid=,command= to check for Chromium with --user-data-dir under ${buildRoot}.`;
  let keepBuildRoot = false;
  const interrupts = new Interrupts(groups, (remaining) => {
    keepBuildRoot = true;
    writeSync(
      2,
      `E2E forced stop. Process groups still present: ${remaining.join(', ') || 'none'}. Check the printed resource names.\n${browserHint}\n`,
    );
    process.exit(130);
  });
  process.on('SIGINT', interrupts.interrupt);
  process.on('SIGTERM', interrupts.interrupt);

  let browser: ReturnType<typeof startProcess> | undefined;
  try {
    const creation = mkdir(buildRoot, { mode: 0o700 });
    try {
      await within('Temporary directory creation', 5_000, () => creation);
    } catch (error) {
      // A timed-out mkdir can still succeed. Only remove the directory on success.
      void creation
        .then(
          () => within('Temporary directory removal', 45_000, removeBuildRoot),
          () => {},
        )
        .catch(reportFailure);
      throw error;
    }
    cleanup.add('temporary directory', async () => {
      if (!keepBuildRoot) await removeBuildRoot();
    });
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
    if (!list) await startStack(settings, buildRoot, emptyFile, cleanup, groups, interrupts);
    interrupts.signal.throwIfAborted();
    const config = chrome ? 'playwright.chrome.config.ts' : 'playwright.config.ts';
    const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
    browser = startProcess(
      groups,
      'Playwright',
      root,
      [cli, 'test', '--config', `e2e/${config}`, '--output', artifacts, ...specFilters, ...args],
      { HOME: homedir(), TMPDIR: buildRoot },
      emptyFile,
      { inheritOutput: true },
    );
    const { exit } = browser;
    process.exitCode = await within(
      'Playwright',
      list ? playwrightListLimit : playwrightRunLimit,
      () => exit,
      interrupts.signal,
    );
  } catch (error) {
    reportFailure(error);
  } finally {
    // Stop Playwright before bringing down its services.
    interrupts.finish('E2E teardown');
    if (browser?.pid !== undefined) {
      const { pid, exit } = browser;
      const keepProfile = () => {
        if (keepBuildRoot) return;
        keepBuildRoot = true;
        reportFailure(new RunnerError(`E2E kept the temporary directory. ${browserHint}`));
      };
      try {
        await groups.stop(pid, {
          signal: 'SIGINT',
          grace: playwrightStopGrace,
          onForce: keepProfile,
        });
        if (!keepBuildRoot) await within('Playwright exit', 3_000, () => exit);
      } catch (error) {
        keepProfile();
        reportFailure(error);
      }
    }
    await groups.stopAll(browser?.pid).catch(reportFailure);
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
