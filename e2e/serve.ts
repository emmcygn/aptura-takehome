import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  RunnerError,
  appEnv,
  awsFileEnv,
  origin,
  ports,
  provisionResource,
  queueEndpoint,
  serviceEnv,
  within,
  type App,
  type Cleanup,
  type RunSettings,
} from './runtime.js';
import type { Interrupts, ProcessGroups } from './teardown.js';

export const root = fileURLToPath(new URL('../', import.meta.url));
const tsx = import.meta.resolve('tsx');
const apps = ['expert', 'ops'] as const;

async function ensureFreePort(port: number) {
  const server = createServer();
  await within(
    `Port ${port} check`,
    5_000,
    () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', () =>
          reject(
            new RunnerError(
              `E2E needs port ${port}. Stop pnpm dev or the process using that port.`,
            ),
          ),
        );
        server.listen(port, () => server.close((error) => (error ? reject(error) : resolve())));
      }),
  ).finally(() => server.close());
}

let logDir: string | undefined;

/** For the local demo only. Saves each service's output in this existing folder. */
export function saveServiceLogs(directory: string | undefined) {
  logDir = directory;
}

export function startProcess(
  groups: ProcessGroups,
  label: string,
  cwd: string,
  args: string[],
  env: Readonly<Record<string, string>>,
  emptyAwsFile: string,
  options: { ready?: RegExp; stopped?: () => void; inheritOutput?: boolean } = {},
) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...env, ...awsFileEnv(emptyAwsFile) },
    detached: true,
    stdio: options.inheritOutput
      ? 'inherit'
      : ['ignore', options.ready ? 'pipe' : 'ignore', 'ignore'],
  });
  const { pid } = child;
  if (pid !== undefined) {
    groups.add(pid, label, () => {
      child.stdout?.destroy();
      child.unref();
    });
    console.log(`E2E ${label} process group ${pid}`);
  }
  const exit = new Promise<number>((resolve) => {
    child.once('error', () => {
      options.stopped?.();
      resolve(1);
    });
    child.once('exit', (code) => {
      options.stopped?.();
      if (pid !== undefined) groups.recordExit(pid);
      resolve(code ?? 1);
    });
  });
  const { ready: pattern } = options;
  const stdout = child.stdout;
  const ready =
    pattern && stdout
      ? Promise.race([
          new Promise<void>((resolve) => {
            const lines = createInterface({ input: stdout });
            lines.on('line', (line) => {
              // For the local demo only. The app's logger already removes private details.
              if (logDir !== undefined) {
                appendFileSync(
                  join(logDir, `${label.split(' ')[0] ?? 'service'}.log`),
                  `${line}\n`,
                  { mode: 0o600 },
                );
              }
              if (pattern.test(line)) resolve();
            });
          }),
          exit.then(() => {
            throw new RunnerError(`${label} stopped before readiness`);
          }),
        ])
      : undefined;
  return { pid, exit, ready };
}

async function probe(url: string, contentType: string, signal: AbortSignal) {
  await within(
    'Readiness probe',
    5_000,
    async () => {
      const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      await response.body?.cancel();
      if (!response.ok || !response.headers.get('content-type')?.includes(contentType)) {
        throw new RunnerError('E2E readiness probe failed');
      }
    },
    signal,
  );
}

export async function startStack(
  settings: RunSettings,
  buildRoot: string,
  emptyAwsFile: string,
  cleanup: Cleanup,
  groups: ProcessGroups,
  interrupts: Interrupts,
) {
  const { signal } = interrupts;
  const cwdFor = (app: App | 'api' | 'worker') => join(root, 'apps', app);

  async function runStep(
    label: string,
    cwd: string,
    args: string[],
    env: Readonly<Record<string, string>>,
    timeout: number,
    stepSignal?: AbortSignal,
  ) {
    stepSignal?.throwIfAborted();
    const child = startProcess(groups, label, cwd, args, env, emptyAwsFile);
    try {
      const code = await within(label, timeout, () => child.exit, stepSignal);
      if (code !== 0) throw new RunnerError(`E2E ${label} failed`);
    } finally {
      if (child.pid !== undefined) await groups.stop(child.pid);
    }
  }

  await within(
    'Port checks',
    5_000,
    () => Promise.all(Object.values(ports).map(ensureFreePort)),
    signal,
  );
  const frontends = apps.map((app) => {
    const cwd = cwdFor(app);
    const require = createRequire(join(cwd, 'package.json'));
    const cli = join(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
    return { app, cwd, cli, outDir: join(buildRoot, app) };
  });

  for (const { app, cwd, cli, outDir } of frontends) {
    await runStep(
      `${app} production build`,
      cwd,
      [cli, 'build', '--outDir', outDir],
      appEnv,
      60_000,
      signal,
    );
  }

  const resource = (verb: string, id: string, timeout: number, stepSignal?: AbortSignal) => {
    if (id !== settings.id) throw new RunnerError('Refusing to operate on another E2E run');
    return runStep(
      verb,
      root,
      ['--import', tsx, 'e2e/resources.ts', verb, id],
      {},
      timeout,
      stepSignal,
    );
  };
  const provision = (
    label: string,
    create: string,
    remove: string,
    preflight?: () => Promise<void>,
  ) => {
    signal.throwIfAborted();
    return provisionResource(
      cleanup,
      label,
      settings.id,
      (id) => resource(create, id, 10_000, signal),
      (id) => resource(remove, id, 25_000),
      preflight,
    );
  };
  await provision('Postgres test database', 'create-database', 'drop-database');
  await resource('migrate-database', settings.id, 60_000, signal);
  await resource('seed-database', settings.id, 30_000, signal);
  await provision('ElasticMQ test queue', 'create-queue', 'delete-queue', () =>
    resource('check-queue', settings.id, 10_000, signal),
  );
  await resource('ping-queue', settings.id, 10_000, signal);
  await provision('MinIO test bucket', 'create-bucket', 'delete-bucket');
  await resource('store-demo-pdfs', settings.id, 30_000, signal);

  const env = serviceEnv(
    settings,
    settings.databaseUrl,
    `${queueEndpoint}/000000000000/${settings.resourceName}`,
  );
  const service = (
    label: string,
    cwd: string,
    args: string[],
    env: Readonly<Record<string, string>>,
    ready: RegExp,
  ) => {
    signal.throwIfAborted();
    const child = startProcess(groups, label, cwd, args, env, emptyAwsFile, {
      ready,
      stopped: () => interrupts.serviceStopped(label),
    });
    return within(
      `${label} readiness`,
      25_000,
      async () => {
        if (!child.ready) throw new RunnerError(`Could not start ${label}`);
        await child.ready;
      },
      signal,
    );
  };
  await Promise.all([
    service(
      'API (port 4000)',
      cwdFor('api'),
      ['--import', tsx, 'src/main.ts'],
      env,
      /"msg":"api listening"/,
    ),
    service(
      'worker',
      cwdFor('worker'),
      ['--import', tsx, 'src/main.ts'],
      env,
      /"msg":"worker started"/,
    ),
  ]);
  await probe(origin('api') + '/readyz', 'application/json', signal);
  await Promise.all(
    frontends.map(({ app, cwd, cli, outDir }) =>
      service(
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
    ),
  );
  await Promise.all(
    apps.flatMap((app) => [
      probe(origin(app) + '/', 'text/html', signal),
      probe(origin(app) + '/api/trpc/auth.me', 'application/json', signal),
    ]),
  );
}
