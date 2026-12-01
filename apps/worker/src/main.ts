import {
  createDeps,
  handleProcessEvents,
  loadEnvOrExit,
  runCleanup,
  runRelay,
} from '@aptura/api/worker';
import { buildJobHandlers } from './handlers.js';

const deps = createDeps('worker', loadEnvOrExit());
const handlers = buildJobHandlers(deps);
const stop = new AbortController();

// Each one finishes what it is doing after `stop` aborts.
const running = Promise.all([
  deps.ports.queue.consume(handlers, stop.signal),
  runRelay({ db: deps.db, queue: deps.ports.queue, log: deps.log }, stop.signal),
  runCleanup(deps, stop.signal),
]);

handleProcessEvents(deps.log, async () => {
  stop.abort();
  await running;
  await deps.db.$client.end();
});

deps.log.info({ jobs: Object.keys(handlers), env: deps.env.NODE_ENV }, 'worker started');
await running;
