import { writeSync } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { root, startProcess, startStack } from './serve.js';

vi.mock('node:fs', () => ({ writeSync: vi.fn() }));
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(),
  realpath: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock('./serve.js', () => ({
  root: '/repo.with [special]+chars',
  startProcess: vi.fn(),
  startStack: vi.fn(),
}));

const browserPid = 42;
const originalArgv = process.argv;
const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(realpath).mockImplementation(async (path) => resolve(String(path)));
  vi.mocked(mkdir).mockResolvedValue(undefined);
  vi.mocked(rm).mockResolvedValue(undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.resetModules();
});

function run(...args: string[]) {
  process.argv = [...originalArgv.slice(0, 2), ...args];
  return import('./run.js');
}

function fakePlaywright() {
  const spawned = Promise.withResolvers<void>();
  const { promise: exit, resolve: settleExit } = Promise.withResolvers<number>();
  let present = true;
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    expect(pid).toBe(-browserPid);
    if (!present) throw Object.assign(new Error(), { code: 'ESRCH' });
    if (signal === 'SIGKILL') end(1);
    return true;
  });
  function end(code: number, reaped = true) {
    present = false;
    if (reaped) settleExit(code);
  }
  vi.mocked(startProcess).mockImplementation((groups) => {
    groups.add(browserPid, 'Playwright');
    spawned.resolve();
    return { pid: browserPid, exit, ready: undefined };
  });
  vi.mocked(startStack).mockResolvedValue(undefined);
  return { spawned: spawned.promise, settleExit, end, kill };
}

it('sends SIGINT on service exit and leaves the profile in place until Playwright exits', async () => {
  const browser = fakePlaywright();
  const done = run();
  await browser.spawned;
  const stack = vi.mocked(startStack).mock.calls[0]!;
  stack[5].serviceStopped('API');
  await vi.advanceTimersByTimeAsync(100);
  const signalsBeforeExit = browser.kill.mock.calls.map(([, signal]) => signal).filter(Boolean);
  const removalsWhileRunning = vi.mocked(rm).mock.calls.length;
  browser.end(1, false);
  await vi.advanceTimersByTimeAsync(100);
  const removalsBeforeExitEvent = vi.mocked(rm).mock.calls.length;
  browser.settleExit(1);
  await done;
  expect(signalsBeforeExit).toEqual(['SIGINT']);
  expect(removalsWhileRunning).toBe(0);
  expect(removalsBeforeExitEvent).toBe(0);
  expect(rm).toHaveBeenCalledOnce();
  expect(console.error).toHaveBeenCalledWith('API stopped during E2E');
  expect(process.exitCode).toBe(1);
});

it('forces stalled Playwright only after five seconds and prints and keeps its profile directory', async () => {
  const browser = fakePlaywright();
  const done = run();
  await browser.spawned;
  vi.mocked(startStack).mock.calls[0]![5].serviceStopped('API');
  await vi.advanceTimersByTimeAsync(4_999);
  const forcedEarly = browser.kill.mock.calls.some(([, signal]) => signal === 'SIGKILL');
  await vi.advanceTimersByTimeAsync(1);
  await done;
  const buildRoot = vi.mocked(mkdir).mock.calls[0]![0];
  expect(forcedEarly).toBe(false);
  expect(browser.kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL');
  expect(rm).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(String(buildRoot)));
});

it('prints a browser profile search hint and keeps the directory on a second Ctrl-C', async () => {
  const browser = fakePlaywright();
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('exit');
  });
  const done = run();
  await browser.spawned;
  const interrupts = vi.mocked(startStack).mock.calls[0]![5];
  interrupts.interrupt();
  expect(() => interrupts.interrupt()).toThrow('exit');
  await done;
  const buildRoot = vi.mocked(mkdir).mock.calls[0]![0];
  expect(exit).toHaveBeenCalledWith(130);
  expect(browser.kill).toHaveBeenCalledWith(-browserPid, 'SIGKILL');
  expect(writeSync).toHaveBeenCalledWith(2, expect.stringContaining('--user-data-dir'));
  expect(writeSync).toHaveBeenCalledWith(2, expect.stringContaining(String(buildRoot)));
  expect(rm).not.toHaveBeenCalled();
});

it.each([true, false])(
  'removes only a directory successfully created after its deadline (created: %s)',
  async (created) => {
    const creationStarted = Promise.withResolvers<void>();
    const creation = Promise.withResolvers<undefined>();
    vi.mocked(mkdir).mockImplementationOnce(() => {
      creationStarted.resolve();
      return creation.promise;
    });
    const done = run('--list');
    await creationStarted.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(console.error).toHaveBeenCalledWith('Temporary directory creation timed out');
    expect(rm).not.toHaveBeenCalled();
    if (created) creation.resolve(undefined);
    else creation.reject(Object.assign(new Error(), { code: 'EEXIST' }));
    await vi.advanceTimersByTimeAsync(0);
    if (created) {
      const buildRoot = vi.mocked(mkdir).mock.calls[0]![0];
      expect(rm).toHaveBeenCalledExactlyOnceWith(buildRoot, { recursive: true, force: true });
    } else {
      expect(rm).not.toHaveBeenCalled();
    }
  },
);

it.each([
  { mode: 'full run', args: [], limit: 600_000 },
  { mode: 'list', args: ['--list'], limit: 30_000 },
])('bounds a stuck Playwright $mode and uses normal cleanup', async ({ args, limit }) => {
  const browser = fakePlaywright();
  const done = run(...args);
  await browser.spawned;
  await vi.advanceTimersByTimeAsync(limit - 1);
  const signalledBeforeDeadline = browser.kill.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1);
  const deadlineSignals = browser.kill.mock.calls.map(([, signal]) => signal).filter(Boolean);
  browser.end(0);
  await vi.advanceTimersByTimeAsync(100);
  await done;
  expect(signalledBeforeDeadline).toBe(0);
  expect(deadlineSignals).toEqual(['SIGINT']);
  expect(console.error).toHaveBeenCalledWith('Playwright timed out');
  expect(rm).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it('passes a case-sensitive Playwright filter for the exact escaped absolute spec path', async () => {
  const browser = fakePlaywright();
  const done = run('--list', 'e2e/folder/a.spec.ts');
  await browser.spawned;
  browser.end(0);
  await done;
  const args = vi.mocked(startProcess).mock.calls[0]![3];
  const filter = args.slice(6).find((arg) => arg.startsWith('/'))!;
  const literal = /^\/(.*)\/([gi]*)$/.exec(filter);
  expect(literal).not.toBeNull();
  const matcher = new RegExp(literal![1]!, literal![2]);
  const spec = join(root, 'e2e/folder/a.spec.ts');
  expect(matcher.test(spec)).toBe(true);
  expect(matcher.test(join(root, 'e2e/strand/e2e/folder/a.spec.ts'))).toBe(false);
  expect(matcher.test(spec.toUpperCase())).toBe(false);
  expect(matcher.test(spec + '.bak')).toBe(false);
  expect(matcher.test(spec.replace('a.spec.ts', 'aXspecXts'))).toBe(false);
});

it('does not replace the requested spec path with the target of a symlink', async () => {
  const requested = join(root, 'e2e/alias.spec.ts');
  const target = join(root, 'e2e/smoke.spec.ts');
  vi.mocked(realpath).mockImplementation(async (path) =>
    resolve(String(path)) === requested ? target : resolve(String(path)),
  );
  const browser = fakePlaywright();
  const done = run('--list', 'e2e/alias.spec.ts');
  await browser.spawned;
  browser.end(0);
  await done;
  const filter = vi.mocked(startProcess).mock.calls[0]![3][6]!;
  const matcher = new RegExp(filter.slice(1, -1));
  expect(matcher.test(requested)).toBe(true);
  expect(matcher.test(target)).toBe(false);
});
