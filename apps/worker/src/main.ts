import { randomInt } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  bindRecoveryHooks,
  checkReadiness,
  createRecoveryRunner,
  createDeps,
  createProcessDeps,
  createRuntimeDb,
  handleProcessEvents,
  listRecoverableJobs,
  loadEnvOrExit,
  monitorOutbox,
  replayJob,
  runCleanup,
  postgresRecoveryLeases,
  runRelay,
  validateModuleHooks,
} from '@aptura/api/worker';
import { registerAnthropicLlm, registerSandboxProviders } from '@aptura/ports';
import { buildJobHandlers } from './handlers.js';

// In-flight jobs have a 60-second deadline. Give them time to finish on a restart.
const RECOVERY_RESTART_DRAIN_MS = 65_000;

try {
  validateModuleHooks();
} catch {
  console.error('worker startup failed: invalid module hook configuration');
  process.exit(1);
}
const env = loadEnvOrExit();
registerAnthropicLlm();
registerSandboxProviders();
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
  if (!(await checkReadiness(deps)).ready) {
    deps.log.fatal('database readiness failed');
    await deps.db.$client.end({ timeout: 1 });
    process.exit(1);
  }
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
    void recovery.stop();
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
  const recovery = createProcessDeps('worker', () =>
    createRecoveryRunner({
      db: deps.db,
      hooks: bindRecoveryHooks(deps),
      leases: postgresRecoveryLeases(deps.db),
      log: deps.log,
      passTimeoutMs: 40_000,
      onStuck: () => {
        void restartAfterStuckHook();
      },
      jitter: (intervalMs) => randomInt(0, Math.min(2_000, Math.floor(intervalMs / 4)) + 1),
    }),
  );
  const running = [
    Promise.resolve().then(() => deps.ports.queue.consume(handlers, stop.signal)),
    runRelay({ db: deps.db, queue: deps.ports.queue, log: deps.log }, stop.signal),
    runCleanup(deps, stop.signal),
    monitorOutbox({ db: monitorDb, log: deps.log }, stop.signal),
  ];
  // Independent of database availability. ECS also detects a frozen event loop.
  const heartbeat = () => writeFileSync('/tmp/aptura-worker-heartbeat', '');
  const heartbeatTimer = setInterval(heartbeat, 15_000).unref();
  let draining: Promise<void> | undefined;
  const drain = () =>
    (draining ??= (async () => {
      stop.abort();
      await Promise.all([recovery.stop(), ...running]);
      clearInterval(heartbeatTimer);
      if (failed) throw new Error('worker crashed during shutdown');
      await closeConnections(1);
    })());
  async function restartAfterStuckHook() {
    deps.log.fatal('worker restarting after stuck recovery pass');
    const forceExit = setTimeout(() => process.exit(1), RECOVERY_RESTART_DRAIN_MS);
    try {
      await drain();
    } catch {
      return fail();
    } finally {
      clearTimeout(forceExit);
    }
    process.exit(1);
  }
  handleProcessEvents(deps.log, drain);
  recovery.start();

  heartbeat();
  deps.log.info({ jobs: Object.keys(handlers), env: deps.env.NODE_ENV }, 'worker started');
  try {
    await Promise.all(running);
  } catch {
    await fail();
  }
}
