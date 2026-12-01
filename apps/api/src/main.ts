import type { Env } from '@aptura/config';
import { handleProcessEvents, loadEnvOrExit } from './core/run-process.js';
import { createDeps } from './deps.js';
import { buildServer } from './server.js';

/** The port the load balancer, its security group and the container health check use. */
const PRODUCTION_PORT = 4000;

/**
 * In production the public `API_URL` says nothing about this process's port.
 * In development it is this server, reachable from this machine only.
 */
function listenOptions(env: Env): { host: string; port: number } {
  if (env.NODE_ENV === 'production') return { host: '0.0.0.0', port: PRODUCTION_PORT };
  return { host: 'localhost', port: Number(new URL(env.API_URL).port || PRODUCTION_PORT) };
}

const env = loadEnvOrExit();
const deps = createDeps('api', env);
const app = buildServer(deps);

handleProcessEvents(deps.log, async () => {
  // Stops accepting connections and waits for the requests in progress.
  await app.close();
  await deps.db.$client.end();
});

const { host, port } = listenOptions(env);
await app.listen({ host, port });
deps.log.info({ port, env: env.NODE_ENV }, 'api listening');
