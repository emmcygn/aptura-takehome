import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cleanup, RunnerError, origin, runSettings } from './runtime.js';
import { saveServiceLogs, startStack } from './serve.js';
import { Interrupts, ProcessGroups } from './teardown.js';

/**
 * Starts the browser-test app and keeps it running so people can try it. It has
 * its own new database, queue and bucket, and only made-up data. Stop it with
 * Ctrl-C to remove them. Give it an existing folder to save the service logs there.
 */
saveServiceLogs(process.argv[2]);
const settings = runSettings();
const buildRoot = join(tmpdir(), `aptura-e2e-${settings.id}`);
const groups = new ProcessGroups();
const cleanup = new Cleanup();
const interrupts = new Interrupts(groups, (remaining) => {
  console.error(
    `Demo forced to stop. Process groups still running: ${remaining.join(', ') || 'none'}. ` +
      `Check the database ${settings.databaseName}, plus the queue and bucket ${settings.resourceName}.`,
  );
  process.exit(130);
});
process.on('SIGINT', interrupts.interrupt);
process.on('SIGTERM', interrupts.interrupt);

function report(error: unknown) {
  if (interrupts.signal.aborted && !(error instanceof RunnerError)) return;
  console.error(error instanceof RunnerError ? error.message : 'The demo failed');
  process.exitCode = 1;
}

try {
  console.log(`Demo database: ${settings.databaseName}`);
  console.log(`Demo queue and bucket: ${settings.resourceName}`);
  await mkdir(buildRoot, { mode: 0o700 });
  cleanup.add('temporary directory', () => rm(buildRoot, { recursive: true, force: true }));
  const emptyFile = join(buildRoot, 'aws-empty');
  await writeFile(emptyFile, '', { flag: 'wx', mode: 0o600 });
  await startStack(settings, buildRoot, emptyFile, cleanup, groups, interrupts);
  console.log(`Demo ready. Expert app: ${origin('expert')} Ops app: ${origin('ops')}`);
  await new Promise<void>((resolve) => {
    if (interrupts.signal.aborted) resolve();
    else interrupts.signal.addEventListener('abort', () => resolve(), { once: true });
  });
} catch (error) {
  report(error);
} finally {
  interrupts.finish('Demo teardown');
  await groups.stopAll().catch(report);
  await cleanup.run().catch(report);
  groups.releaseRemaining();
  process.removeListener('SIGINT', interrupts.interrupt);
  process.removeListener('SIGTERM', interrupts.interrupt);
}
