import { addAbortListener } from 'node:events';
import type { Db } from '@aptura/db';
import { errorLabel } from '../errors/describe-error.js';
import type { RecoveryHook } from '../hooks.js';
import type { AppLogger } from '../logger.js';
import { attachRecoveryFence, detachRecoveryFence, type RecoveryFence } from './fence.js';

const MAX_INTERVAL_MS = 2_147_483_647; // Node clamps larger intervals to 1 ms.
const SHUTDOWN_MS = 10_000;
const RELEASE_TIMEOUT_MS = 8_000;
const STUCK_SAMPLE_MS = 5_000;
const STUCK_GRACE_MS = 10_000;

export interface RecoveryLease {
  /** Abort as soon as ownership can no longer be guaranteed. */
  readonly lost: AbortSignal;
  /** Release this acquisition only, even if a worker has since taken over. */
  release(): Promise<boolean | void>;
  readonly fence?: RecoveryFence;
}

export interface RecoveryLeaseProvider {
  /**
   * Acquire exclusive ownership for this name, or return null if held elsewhere.
   * The signal cancels the pass. Providers may let the lease expire on cancellation.
   */
  tryAcquire(name: string, signal: AbortSignal): Promise<RecoveryLease | null>;
}

export interface RecoveryRunner {
  start(): void;
  /** Permanently stops this runner and reports passes still busy after 10 seconds. */
  stop(): Promise<{ unfinished: readonly string[] }>;
}

interface Pass {
  controller: AbortController;
  lossListener?: Disposable;
  deadline?: ReturnType<typeof setTimeout>;
  stuckSample?: ReturnType<typeof setTimeout>;
  stuckDeadline?: ReturnType<typeof setTimeout>;
  pastStuckGrace?: boolean;
  releasing?: boolean;
}

interface Schedule {
  hook: RecoveryHook;
  timer?: ReturnType<typeof setTimeout>;
  lastSuccess: number | null;
  failures: number;
  pass?: Pass;
}

/** Each pass runs one batch. Hooks own their durable cursors and cancellation checks. */
export function createRecoveryRunner(deps: {
  db: Db;
  hooks: readonly RecoveryHook[];
  leases: RecoveryLeaseProvider;
  log: AppLogger;
  jitter?(intervalMs: number): number;
  passTimeoutMs?: number;
  /** Request a process restart when a cancelled pass outlives the stuck grace period. */
  onStuck?(): void;
}): RecoveryRunner {
  const { db, leases, log } = deps;
  const seen = new Set<string>();
  const schedules: Schedule[] = deps.hooks.map((hook) => {
    const { name, intervalMs, batchSize } = hook;
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new Error('Invalid recovery hook name');
    }
    if (seen.has(name)) throw new Error('Duplicate recovery hook name');
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_INTERVAL_MS) {
      throw new Error('Invalid recovery hook interval');
    }
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
      throw new Error('Invalid recovery hook batch size');
    }
    seen.add(name);
    return {
      hook: { name, intervalMs, batchSize, run: hook.run.bind(hook) },
      lastSuccess: null,
      failures: 0,
    };
  });

  let started = false;
  let stopping: ReturnType<RecoveryRunner['stop']> | undefined;
  let onPassFinished: (() => void) | undefined;

  function warn(error: unknown, hookIndex: number, message: string): void {
    let failure = 'UnknownError';
    try {
      failure = errorLabel(error);
    } catch {
      // Even reading properties of a thrown value can fail.
    }
    log.warn({ hookIndex, failure }, message);
  }

  function sample(schedule: Schedule, stuck: boolean): void {
    const { hook, lastSuccess, failures } = schedule;
    log.info(
      { hook: hook.name, lastSuccess, failures, stuck: Number(stuck) },
      'recovery: state sampled',
    );
  }

  async function runPass(schedule: Schedule, pass: Pass, hookIndex: number): Promise<void> {
    const { hook } = schedule;
    const { signal } = pass.controller;
    let lease: RecoveryLease | null = null;
    let completed = false;
    let failed = false;
    let stalled = false;
    const losePass = () => {
      if (signal.aborted) return;
      stalled = true;
      schedule.failures += 1;
      sample(schedule, true);
      pass.stuckSample = setTimeout(() => sample(schedule, true), STUCK_SAMPLE_MS);
      pass.stuckDeadline = setTimeout(() => {
        sample(schedule, true);
        if (deps.onStuck === undefined) {
          pass.stuckSample = setInterval(() => sample(schedule, true), STUCK_SAMPLE_MS);
          return;
        }
        pass.pastStuckGrace = true;
        void stop();
        deps.onStuck();
      }, STUCK_GRACE_MS);
      pass.controller.abort();
    };
    if (deps.passTimeoutMs !== undefined) pass.deadline = setTimeout(losePass, deps.passTimeoutMs);
    try {
      if (signal.aborted) return;
      lease = await leases.tryAcquire(hook.name, signal);
      if (lease === null || signal.aborted) return;
      if (lease.lost.aborted) {
        losePass();
        return;
      }
      pass.lossListener = addAbortListener(lease.lost, losePass);
      if (lease.fence !== undefined) attachRecoveryFence(signal, lease.fence);
      await hook.run({ db, limit: hook.batchSize, signal });
      completed = true;
    } catch (error) {
      failed = true;
      if (!signal.aborted) warn(error, hookIndex, 'recovery pass failed');
    } finally {
      pass.lossListener?.[Symbol.dispose]();
      pass.lossListener = undefined;
      clearTimeout(pass.deadline);
      clearInterval(pass.stuckSample);
      clearTimeout(pass.stuckDeadline);
      detachRecoveryFence(signal);
      if (lease !== null) {
        pass.releasing = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Lease release timed out')),
              RELEASE_TIMEOUT_MS,
            );
          });
          if ((await Promise.race([lease.release(), deadline])) === false) failed = true;
        } catch (error) {
          failed = true;
          if (!signal.aborted) warn(error, hookIndex, 'recovery lease release failed');
        } finally {
          clearTimeout(timer);
        }
      }
      if (!signal.aborted) {
        if (failed) schedule.failures += 1;
        if (completed && !failed && !lease?.lost.aborted) schedule.lastSuccess = Date.now();
      }
      if (!signal.aborted || (stalled && stopping === undefined)) sample(schedule, false);
      schedule.pass = undefined;
      onPassFinished?.();
    }
  }

  function start(): void {
    if (started || stopping !== undefined) return;
    started = true;
    schedules.forEach((schedule, hookIndex) => {
      const tick = () => {
        if (stopping !== undefined || schedule.pass !== undefined) return;
        const pass = { controller: new AbortController() };
        schedule.pass = pass;
        return Promise.resolve().then(() => runPass(schedule, pass, hookIndex));
      };
      if (deps.jitter === undefined) {
        schedule.timer = setInterval(tick, schedule.hook.intervalMs);
        tick();
      } else {
        const jitter = deps.jitter;
        const next = async () => {
          await tick();
          if (stopping === undefined) {
            schedule.timer = setTimeout(
              next,
              schedule.hook.intervalMs + jitter(schedule.hook.intervalMs),
            );
          }
        };
        schedule.timer = setTimeout(next, jitter(schedule.hook.intervalMs));
      }
    });
  }

  function stop(): ReturnType<RecoveryRunner['stop']> {
    if (stopping !== undefined) return stopping;

    const active = schedules.filter(({ pass }) => pass !== undefined);
    const waiting = active.filter(({ pass }) => !pass?.pastStuckGrace);
    if (waiting.length === 0) {
      stopping = Promise.resolve({ unfinished: active.map(({ hook }) => hook.name) });
    } else {
      stopping = new Promise((resolve) => {
        const finish = () => {
          clearTimeout(deadline);
          onPassFinished = undefined;
          const unfinished = active.filter(({ pass }) => pass !== undefined);
          for (const schedule of waiting.filter(
            ({ pass }) => pass !== undefined && !pass.releasing,
          )) {
            sample(schedule, true);
          }
          resolve({ unfinished: unfinished.map(({ hook }) => hook.name) });
        };
        const deadline = setTimeout(finish, SHUTDOWN_MS);
        onPassFinished = () => {
          if (waiting.every(({ pass }) => pass === undefined)) finish();
        };
      });
    }

    for (const schedule of schedules) {
      clearInterval(schedule.timer);
      schedule.timer = undefined;
      const { pass } = schedule;
      if (pass === undefined) continue;
      clearTimeout(pass.deadline);
      clearInterval(pass.stuckSample);
      clearTimeout(pass.stuckDeadline);
      pass.lossListener?.[Symbol.dispose]();
      pass.lossListener = undefined;
      pass.controller.abort();
    }
    return stopping;
  }

  return { start, stop };
}
