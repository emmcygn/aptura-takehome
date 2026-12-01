import { writeFileSync } from 'node:fs';
import {
  createDeps,
  createProcessDeps,
  createRuntimeDb,
  handleProcessEvents,
  listRecoverableJobs,
  loadEnvOrExit,
  monitorOutbox,
  replayJob,
  runCleanup,
  runFakePdfCleanup,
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
  const monitorDb = createProcessDeps('worker', () => createRuntimeDb(env.DATABASE_URL, 1));
  const stop = new AbortController();
  const closeConnections = async (timeout: number) => {
    const results = await Promise.allSettled(
      [deps.db, monitorDb].map((db) => db.$client.end({ timeout })),
    );
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('worker database shutdown failed');
    }
  };
  let failed = false;
  const fail = async (): Promise<void> => {
    if (failed) return;
    failed = true;
    stop.abort();
    deps.log.fatal('worker crashed');
    const forceExit = setTimeout(() => process.exit(1), 5_000);
    try {
      await closeConnections(0);
    } finally {
      clearTimeout(forceExit);
      process.exit(1);
    }
  };
  const handlers = createProcessDeps('worker', () =>
    buildJobHandlers(deps, undefined, () => {
      void fail();
    }),
  );
  const running = [
    Promise.resolve().then(() => deps.ports.queue.consume(handlers, stop.signal)),
    runRelay({ db: deps.db, queue: deps.ports.queue, log: deps.log }, stop.signal),
    runCleanup(deps, stop.signal),
    runFakePdfCleanup({ ...deps, blob: deps.ports.blob }, stop.signal),
    monitorOutbox({ db: monitorDb, log: deps.log }, stop.signal),
  ];
  // Independent of database availability. ECS also detects a frozen event loop.
  const heartbeat = () => writeFileSync('/tmp/aptura-worker-heartbeat', '');
  const heartbeatTimer = setInterval(heartbeat, 15_000).unref();
  handleProcessEvents(deps.log, async () => {
    stop.abort();
    await Promise.all(running);
    clearInterval(heartbeatTimer);
    if (failed) throw new Error('worker crashed during shutdown');
    await closeConnections(1);
  });

  heartbeat();
  deps.log.info({ jobs: Object.keys(handlers), env: deps.env.NODE_ENV }, 'worker started');
  try {
    await Promise.all(running);
  } catch {
    await fail();
  }
}
