import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('stops polling, finishes the in-flight job and exits with 1 after a stuck recovery hook', async () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const { outputFiles } = await build({
    absWorkingDir: cwd,
    entryPoints: ['src/main.ts'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    plugins: [
      {
        name: 'process-dependencies',
        setup(builder) {
          builder.onResolve({ filter: /^@aptura\/api\/worker$/ }, () => ({
            path: 'worker-dependencies',
            namespace: 'test',
          }));
          builder.onResolve({ filter: /^node:fs$/ }, ({ importer }) =>
            importer.endsWith('/src/main.ts')
              ? { path: 'heartbeat', namespace: 'test' }
              : undefined,
          );
          builder.onLoad({ filter: /^heartbeat$/, namespace: 'test' }, () => ({
            contents: 'export const writeFileSync = () => {};',
          }));
          builder.onLoad({ filter: /^worker-dependencies$/, namespace: 'test' }, () => ({
            resolveDir: cwd,
            contents: `
            import { setTimeout as delay } from 'node:timers/promises';
            import { createRecoveryRunner as realRunner } from '../api/src/core/recovery/runner.ts';
            import { MemoryQueue } from '../../packages/ports/src/adapters/memory-queue.ts';
            export const validateModuleHooks = () => {};
            export const loadEnvOrExit = () => ({ NODE_ENV: 'test' });
            export const createProcessDeps = (_, create) => create();
            export const checkReadiness = async () => ({ ready: true });
            export const createRuntimeDb = () => ({ $client: { end: async () => {} } });
            export const handleProcessEvents = () => {};
            export const listRecoverableJobs = () => {}, replayJob = () => {};
            export const monitorOutbox = () => Promise.resolve(), runCleanup = monitorOutbox, runRelay = monitorOutbox;
            export const bindRecoveryHooks = () => [{
              name: 'test.stuck', intervalMs: 60_000, batchSize: 1,
              run: () => new Promise(() => {}),
            }];
            export const postgresRecoveryLeases = () => ({
              tryAcquire: async () => ({ lost: new AbortController().signal, release: async () => {} }),
            });
            export const createRecoveryRunner = (options) =>
              realRunner({ ...options, jitter: () => 0, passTimeoutMs: 100 });
            export const createDeps = (_, env) => ({
              env, db: createRuntimeDb(),
              log: { info: () => {}, fatal: (message) => console.log(message) },
              ports: { queue: { consume: async (_, signal) => {
                const queue = new MemoryQueue();
                await queue.enqueue('test.drain', { sequence: 1 });
                const stopped = new Promise(resolve =>
                  signal.addEventListener('abort', resolve, { once: true }),
                );
                await queue.consume({
                  'test.drain': async ({ sequence }) => {
                    if (sequence !== 1) {
                      console.log('new job started');
                      return;
                    }
                    console.log('job started');
                    await stopped;
                    console.log('polling stopped');
                    await queue.enqueue('test.drain', { sequence: 2 });
                    console.log('new job offered');
                    await delay(100);
                    console.log('job finished');
                  },
                }, signal);
              } } },
            });
          `,
          }));
          builder.onResolve({ filter: /^\.\/handlers\.js$/ }, () => ({
            path: 'handlers',
            namespace: 'test',
          }));
          builder.onLoad({ filter: /^handlers$/, namespace: 'test' }, () => ({
            contents: 'export const buildJobHandlers = () => ({});',
          }));
        },
      },
    ],
  });
  const bundle = outputFiles[0];
  if (bundle === undefined) throw new Error('Missing worker bundle');
  const result = await new Promise<{
    code: number | string | null | undefined;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    const child = execFile(
      process.execPath,
      ['--input-type=module', '-'],
      {
        env: {},
        timeout: 16_000,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr }),
    );
    child.stdin?.end(bundle.text);
  });
  expect(result).toEqual({
    code: 1,
    stdout:
      'job started\nworker restarting after stuck recovery pass\npolling stopped\nnew job offered\njob finished\n',
    stderr: '',
  });
});
