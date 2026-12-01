import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { provision } from './resources.js';
import { appEnv, Cleanup, origin, ports, runSettings, type App } from './runtime.js';

const stop = new AbortController();
const cleanup = new Cleanup();
const services = new Cleanup();
const tsx = import.meta.resolve('tsx');
const apps = ['expert', 'ops'] as const;
let setupWork: Promise<void> | undefined;
let unexpectedExit: Error | undefined;

const cwdFor = (app: App | 'api' | 'worker') =>
  fileURLToPath(new URL(`../apps/${app}/`, import.meta.url));

async function ensureFreePort(port: number) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', () =>
      reject(new Error(`E2E needs port ${port}. Stop pnpm dev or the process using that port.`)),
    );
    server.listen(port, () => server.close((error) => (error ? reject(error) : resolve())));
  });
}

function start(
  label: string,
  cwd: string,
  args: string[],
  env: Readonly<Record<string, string>>,
  readyPattern?: RegExp,
) {
  stop.signal.throwIfAborted();
  const isolatedGroup = process.platform !== 'win32';
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    detached: isolatedGroup,
    // App output can contain request details. Only fixed readiness lines are consumed here.
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  const lines = createInterface({ input: child.stdout });
  const signalChild = (signal: NodeJS.Signals) => {
    if (!isolatedGroup || child.pid === undefined) {
      child.kill(signal);
      return;
    }
    try {
      // Include descendants of the build tool or runtime process.
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  };
  services.add(label, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    signalChild('SIGTERM');
    const force = setTimeout(() => signalChild('SIGKILL'), 12_000);
    try {
      await exit;
    } finally {
      clearTimeout(force);
    }
  });
  const failed = () => new Error(`${label} stopped before it was ready`);
  if (readyPattern !== undefined) {
    void exit.then(() => {
      if (!stop.signal.aborted) {
        unexpectedExit = new Error(`${label} stopped before E2E teardown`);
        stop.abort(unexpectedExit);
      }
    });
  }

  const ready =
    readyPattern === undefined
      ? exit.then((code) => {
          if (code !== 0) throw failed();
        })
      : Promise.race([
          new Promise<void>((resolve) => {
            lines.on('line', (line) => {
              if (readyPattern.test(line)) resolve();
            });
          }),
          exit.then(() => {
            throw failed();
          }),
        ]);
  return ready;
}

async function probe(url: string, contentType: string) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5_000)]),
  });
  await response.body?.cancel();
  if (!response.ok || !response.headers.get('content-type')?.includes(contentType)) {
    throw new Error('Readiness response had an unexpected status or content type');
  }
}

async function startStack() {
  // Check all interfaces before creating anything, including when an occupied
  // port is serving something other than HTTP.
  await Promise.all(Object.values(ports).map(ensureFreePort));
  stop.signal.throwIfAborted();
  let stage = 'temporary build directory';
  try {
    const buildRoot = await mkdtemp(join(tmpdir(), 'aptura-e2e-'));
    cleanup.add('browser build directory', () => rm(buildRoot, { recursive: true, force: true }));
    const frontends = apps.map((app) => {
      const cwd = cwdFor(app);
      const require = createRequire(join(cwd, 'package.json'));
      const cli = join(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
      const outDir = join(buildRoot, app);
      return { app, cwd, cli, outDir };
    });

    for (const { app, cwd, cli, outDir } of frontends) {
      stage = `${app} production build`;
      await start(stage, cwd, [cli, 'build', '--outDir', outDir], appEnv);
    }
    stop.signal.throwIfAborted();
    stage = 'local Postgres, ElasticMQ and MinIO setup';
    const env = await provision(runSettings(), cleanup, stop.signal);

    stage = 'API and worker readiness';
    const api = start(
      'API (port 4000)',
      cwdFor('api'),
      ['--import', tsx, 'src/main.ts'],
      env,
      /"msg":"api listening"/,
    );
    const worker = start(
      'worker',
      cwdFor('worker'),
      ['--import', tsx, 'src/main.ts'],
      env,
      /"msg":"worker started"/,
    );
    await Promise.all([api, worker]);
    await probe(origin('api') + '/readyz', 'application/json');

    stage = 'Vite preview and API proxy readiness';
    const previews = frontends.map(({ app, cwd, cli, outDir }) =>
      start(
        `${app} preview (port ${ports[app]})`,
        cwd,
        [
          cli,
          'preview',
          '--host',
          'localhost',
          '--port',
          String(ports[app]),
          '--strictPort',
          '--outDir',
          outDir,
        ],
        appEnv,
        /Local:.*http:\/\/localhost:/,
      ),
    );
    await Promise.all(previews);
    await Promise.all(
      apps.flatMap((app) => [
        probe(origin(app) + '/', 'text/html'),
        probe(origin(app) + '/api/trpc/auth.me', 'application/json'),
      ]),
    );
    stop.signal.throwIfAborted();
  } catch {
    stop.signal.throwIfAborted();
    throw new Error(`Aptura E2E failed during ${stage}`);
  }
}

export default async function setup() {
  stop.signal.throwIfAborted();
  const deadline = setTimeout(() => stop.abort(new Error('Aptura E2E startup timed out')), 180_000);
  // Global teardown is registered before setup so it can join setup and clean
  // up even when Playwright is interrupted before setup has returned.
  setupWork = startStack();
  const { promise: cancelled, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(stop.signal.reason);
  stop.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([setupWork, cancelled]);
  } finally {
    clearTimeout(deadline);
    stop.signal.removeEventListener('abort', onAbort);
  }
}

export async function stopStack() {
  stop.abort(new Error('Aptura E2E setup interrupted'));
  try {
    await services.run();
  } finally {
    // An in-flight provisioning call may have created a resource. Wait until
    // it has registered its cleanup before attempting to delete anything.
    await setupWork?.catch(() => undefined);
    await cleanup.run();
  }
  if (unexpectedExit) throw unexpectedExit;
}
