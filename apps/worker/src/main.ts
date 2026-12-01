import {
  createDeps,
  createProcessDeps,
  handleProcessEvents,
  listRecoverableJobs,
  loadEnvOrExit,
  monitorOutbox,
  replayJob,
  runCleanup,
  runRelay,
} from '@aptura/api/worker';
import { buildJobHandlers } from './handlers.js';

const env = loadEnvOrExit();
const deps = createProcessDeps('worker', () => createDeps('worker', env));
const args = process.argv.slice(2);

if (args.length > 0) {
  try {
    const [command, id] = args;
    if (command === 'list-recoverable' && args.length <= 2) {
      console.log(JSON.stringify(await listRecoverableJobs(deps.db, id)));
    } else if (command === 'replay-job' && id !== undefined && args.length === 2) {
      const queued = await replayJob(deps.db, id);
      console.log(queued ? 'Job scheduled for redelivery.' : 'Job unavailable for replay.');
      if (!queued) process.exitCode = 1;
    } else {
      console.error('Usage: main.js list-recoverable [after-job-id] | replay-job <job-id>');
      process.exitCode = 1;
    }
  } catch {
    console.error('Job recovery failed.');
    process.exitCode = 1;
  } finally {
    try {
      await deps.db.$client.end({ timeout: 5 });
    } catch {
      deps.log.fatal('job recovery shutdown failed');
      process.exitCode = 1;
    }
  }
} else {
  const handlers = createProcessDeps('worker', () => buildJobHandlers(deps));
  const stop = new AbortController();

  const running = [
    Promise.resolve().then(() => deps.ports.queue.consume(handlers, stop.signal)),
    runRelay({ db: deps.db, queue: deps.ports.queue, log: deps.log }, stop.signal),
    runCleanup(deps, stop.signal),
    monitorOutbox(deps, stop.signal),
  ];
  handleProcessEvents(deps.log, async () => {
    stop.abort();
    const settled = await Promise.allSettled(running);
    await deps.db.$client.end({ timeout: 5 });
    if (settled.some((result) => result.status === 'rejected')) {
      throw new Error('worker shutdown failed');
    }
  });

  deps.log.info({ jobs: Object.keys(handlers), env: deps.env.NODE_ENV }, 'worker started');
  try {
    await Promise.all(running);
  } catch {
    if (!stop.signal.aborted) {
      deps.log.fatal('worker crashed');
      process.exit(1);
    }
  }
}
