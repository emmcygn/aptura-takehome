import { setTimeout as delay } from 'node:timers/promises';
import type { Env } from '@aptura/config';
import { registerAnthropicLlm, registerSandboxProviders } from '@aptura/ports';
import { createProcessDeps, handleProcessEvents, loadEnvOrExit } from './core/run-process.js';
import { checkReadiness } from './core/http/readiness.js';
import { createLogger } from './core/logger.js';
import { createDeps } from './deps.js';
import { buildServer } from './server.js';

/** The port the load balancer, its security group and the container health check use. */
const PRODUCTION_PORT = 4000;
// Let the runtime pool settle a silent probe before spending another startup attempt.
const STARTUP_PROBE_TIMEOUT_MS = 10_000;

/**
 * In production the public `API_URL` says nothing about this process's port.
 * In development it is this server, reachable from this machine only.
 */
function listenOptions(env: Env): { host: string; port: number } {
  if (env.NODE_ENV === 'production') return { host: '0.0.0.0', port: PRODUCTION_PORT };
  return { host: 'localhost', port: Number(new URL(env.API_URL).port || PRODUCTION_PORT) };
}

const logger = createLogger('api');

async function start(): Promise<void> {
  const env = loadEnvOrExit();
  registerAnthropicLlm();
  registerSandboxProviders();
  const { deps, app } = createProcessDeps('api', () => {
    const deps = createDeps('api', env);
    return { deps, app: buildServer(deps) };
  });
  const stop = new AbortController();
  let queueDiagnostic: NodeJS.Timeout | undefined;

  handleProcessEvents(deps.log, async () => {
    stop.abort();
    clearInterval(queueDiagnostic);
    try {
      await app.close();
    } finally {
      await deps.db.$client.end({ timeout: 5 });
    }
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { ready } = await checkReadiness(deps, STARTUP_PROBE_TIMEOUT_MS);
    if (stop.signal.aborted) return;
    if (ready) {
      const { host, port } = listenOptions(env);
      try {
        await app.listen({ host, port });
      } catch (error) {
        if (stop.signal.aborted) return;
        throw error;
      }
      if (stop.signal.aborted) return;
      deps.log.info({ port, env: env.NODE_ENV }, 'api listening');
      // A stalled diagnostic never starts another ping. Queue status does not
      // affect either the startup gate or database readiness.
      let checkingQueue = false;
      queueDiagnostic = setInterval(() => {
        if (checkingQueue) return;
        checkingQueue = true;
        const stalled = setTimeout(() => {
          deps.log.warn({ check: 'queue' }, 'queue diagnostic timed out');
        }, 2_000).unref();
        void Promise.resolve()
          .then(() => deps.ports.queue.ping())
          .catch(() => {
            deps.log.warn({ check: 'queue' }, 'queue diagnostic failed');
          })
          .finally(() => {
            clearTimeout(stalled);
            checkingQueue = false;
          });
      }, 60_000).unref();
      return;
    }
    if (attempt < 3) {
      await delay(1_000, undefined, { signal: stop.signal }).catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
      });
      if (stop.signal.aborted) return;
    }
  }
  deps.log.fatal(
    { check: 'database' },
    'database unreachable or required schema migrations missing',
  );
  process.exit(1);
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'api startup failed');
  process.exit(1);
});
