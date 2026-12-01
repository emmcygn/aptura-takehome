import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { parseArgs } from './arguments.js';
import {
  awsFileEnv,
  Cleanup,
  provisionResource,
  reserveArtifacts,
  runSettings,
  within,
} from './runtime.js';
import { startProcess } from './serve.js';
import { Interrupts, ProcessGroups } from './teardown.js';

vi.mock('node:child_process', { spy: true });

it('passes only documented options and literal spec paths to Playwright', () => {
  expect(
    parseArgs([
      'e2e/folder/a.spec.ts',
      '--chrome',
      '--headed',
      '--grep',
      'smoke',
      '--retries=1',
      '--list',
    ]),
  ).toEqual({
    chrome: true,
    list: true,
    specs: ['e2e/folder/a.spec.ts'],
    args: ['--headed', '--grep=smoke', '--retries=1', '--list'],
  });
  for (const args of [
    ['--output', 'dist'],
    ['--output=dist'],
    ['-c'],
    ['--config=evil.ts'],
    ['--'],
    ['--update-snapshots'],
    ['--trace', 'on'],
    ['e2e/../outside.spec.ts'],
    ['e2e/a.*.spec.ts'],
    ['--grep', '--output=dist'],
    ['--retries', '-1'],
    ['--chrome=true'],
  ]) {
    expect(() => parseArgs(args)).toThrow(/E2E argument/);
  }
  expect(runSettings().outputDir).not.toBe(runSettings().outputDir);
});

function groups() {
  const alive = new Set<number>();
  const kill = vi.fn((pid: number, signal: NodeJS.Signals | 0) => {
    if (!alive.has(-pid)) throw Object.assign(new Error(), { code: 'ESRCH' });
    if (signal === 'SIGKILL') alive.delete(-pid);
  });
  return { alive, kill, owned: new ProcessGroups(kill, 30, 30, 10) };
}

it('forgets an exited leader’s group before its number can be reused', async () => {
  vi.useFakeTimers();
  try {
    const { alive, kill, owned } = groups();
    alive.add(42);
    const release = vi.fn();
    owned.add(42, 'API', release);
    owned.recordExit(42);
    alive.delete(42);
    await vi.advanceTimersByTimeAsync(250);
    alive.add(42);
    kill.mockClear();
    expect(owned.forceAll()).toEqual([]);
    expect(kill).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(alive.has(42)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('clears exited-leader checks when releasing groups during cleanup', async () => {
  vi.useFakeTimers();
  const setCheck = vi.spyOn(globalThis, 'setInterval');
  try {
    const { alive, kill, owned } = groups();
    alive.add(42);
    owned.add(42, 'API');
    owned.recordExit(42);
    expect(setCheck.mock.results[0]?.value.hasRef()).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(kill.mock.calls.length).toBeGreaterThan(1);
    owned.releaseRemaining();
    kill.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    setCheck.mockRestore();
    vi.useRealTimers();
  }
});

it('drains an owned group after the leader exits and leaves other groups alone', async () => {
  vi.useFakeTimers();
  try {
    const { alive, kill, owned } = groups();
    alive.add(42);
    alive.add(43);
    owned.add(42, 'API');
    const stopped = owned.stop(42);
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(kill).toHaveBeenCalledWith(-42, 'SIGTERM');
    expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL');
    expect(kill).toHaveBeenLastCalledWith(-42, 0);
    expect(alive).toEqual(new Set([43]));
  } finally {
    vi.useRealTimers();
  }
});

it('reports an undrained group and releases its handles after the force deadline', async () => {
  vi.useFakeTimers();
  try {
    const kill = vi.fn();
    const owned = new ProcessGroups(kill, 30, 30, 10);
    const release = vi.fn();
    owned.add(42, 'worker', release);
    const stopped = expect(owned.stop(42)).rejects.toThrow('still present after SIGKILL');
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(owned.remaining()).toEqual(['worker (group 42)']);
    expect(release).not.toHaveBeenCalled();
    owned.releaseRemaining();
    expect(release).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a stuck startup migration', async () => {
  vi.useFakeTimers();
  try {
    const failure = vi.fn();
    void within('migrations', 10, () => new Promise<void>(() => {})).catch(failure);
    await vi.advanceTimersByTimeAsync(10);
    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'migrations timed out' }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it('bounds a stuck drop independently and runs the remaining cleanup steps', async () => {
  vi.useFakeTimers();
  try {
    const failure = vi.fn();
    const remove = vi.fn(async () => {});
    const cleanup = new Cleanup(20);
    cleanup.add('queue', remove);
    cleanup.add('database', () => new Promise<void>(() => {}));
    void cleanup.run().catch(failure);
    await vi.advanceTimersByTimeAsync(20);
    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Cleanup failed for database' }),
    );
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('starts normal cleanup on the first Ctrl-C and forces and reports survivors on the second', () => {
  const { alive, kill, owned } = groups();
  alive.add(42);
  owned.add(42, 'API');
  kill.mockImplementationOnce(() => {});
  const forced = vi.fn();
  const interrupts = new Interrupts(owned, forced);
  interrupts.interrupt();
  expect(interrupts.signal.aborted).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  interrupts.interrupt();
  expect(kill).toHaveBeenCalledWith(-42, 'SIGKILL');
  expect(forced).toHaveBeenCalledWith(['API (group 42)']);
});

it('reports a service exit even while its stdout is still open', async () => {
  const { alive, owned } = groups();
  alive.add(42);
  const interrupts = new Interrupts(owned, vi.fn());
  const child = Object.assign(new ChildProcess(), { pid: 42, stdout: new PassThrough() });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const service = startProcess(
      owned,
      'API',
      '.',
      [],
      { AWS_CONFIG_FILE: '/fake/synthetic-config' },
      '/fake/owned-empty',
      {
        ready: /ready/,
        stopped: () => interrupts.serviceStopped('API'),
      },
    );
    expect(spawn).toHaveBeenLastCalledWith(
      process.execPath,
      [],
      expect.objectContaining({
        env: {
          AWS_CONFIG_FILE: '/fake/owned-empty',
          AWS_SHARED_CREDENTIALS_FILE: '/fake/owned-empty',
        },
      }),
    );
    child.stdout.write('ready\n');
    await service.ready;
    child.emit('exit', 1, null);
    expect(interrupts.signal.reason).toMatchObject({ message: 'API stopped during E2E' });
    expect(alive.has(42)).toBe(true);
  } finally {
    child.stdout.end();
    log.mockRestore();
    owned.releaseRemaining();
  }
});

it('reserves an exclusive artifact directory and keeps previous results intact', async () => {
  const suite = await realpath(await mkdtemp(join(tmpdir(), 'aptura-artifact-test-')));
  try {
    const { id } = runSettings();
    const output = await reserveArtifacts(suite, id);
    const trace = join(output, 'trace.zip');
    await writeFile(trace, 'earlier run');
    await expect(reserveArtifacts(suite, id)).rejects.toThrow();
    expect(await readFile(trace, 'utf8')).toBe('earlier run');
  } finally {
    await rm(suite, { recursive: true, force: true });
  }
});

it('refuses to create or delete a queue when its name is already in use', async () => {
  const cleanup = new Cleanup();
  const create = vi.fn(async () => {});
  const remove = vi.fn(async () => {});
  await expect(
    provisionResource(cleanup, 'queue', runSettings().resourceName, create, remove, async () => {
      throw new Error('Queue already exists');
    }),
  ).rejects.toThrow('Queue already exists');
  await cleanup.run();
  expect(create).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each(['database', 'queue', 'bucket'])(
  'cleans up the exact %s after a lost create reply',
  async (kind) => {
    const settings = runSettings();
    const name = kind === 'database' ? settings.databaseName : settings.resourceName;
    const remove = vi.fn(async (target: string) => void target);
    const cleanup = new Cleanup();
    const create = vi.fn(async (target: string) => {
      expect(target).toBe(name);
      throw new Error('reply lost');
    });
    await expect(provisionResource(cleanup, kind, name, create, remove)).rejects.toThrow(
      'reply lost',
    );
    await cleanup.run();
    expect(remove).toHaveBeenCalledExactlyOnceWith(name);
  },
);

it('ignores synthetic shared AWS files with FIPS enabled in a child process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aptura-aws-test-'));
  try {
    const config = join(dir, 'config');
    const credentials = join(dir, 'credentials');
    const empty = join(dir, 'empty');
    await Promise.all([
      writeFile(config, '[default]\nuse_fips_endpoint = true\n'),
      writeFile(credentials, '[default]\nuse_fips_endpoint = true\n'),
      writeFile(empty, ''),
    ]);
    const program = `
      const { createRequire } = require('node:module');
      const { SQSClient } = createRequire(process.cwd() + '/packages/ports/package.json')('@aws-sdk/client-sqs');
      const client = new SQSClient({ region: 'us-east-1', credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' } });
      client.config.useFipsEndpoint().then((value) => process.stdout.write(String(value)));
    `;
    const files = { AWS_CONFIG_FILE: config, AWS_SHARED_CREDENTIALS_FILE: credentials };
    const probe = (env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, ['-e', program], { env, timeout: 5_000, encoding: 'utf8' });
    expect(probe(files).stdout).toBe('true');
    expect(awsFileEnv(empty)).toEqual({
      AWS_CONFIG_FILE: empty,
      AWS_SHARED_CREDENTIALS_FILE: empty,
    });
    expect(probe({ ...files, ...awsFileEnv(empty) }).stdout).toBe('false');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
