import { addAbortListener } from 'node:events';
import type { Db } from '@aptura/db';
import { errorLabel } from '../errors/describe-error.js';
import type { RecoveryHook } from '../hooks.js';
import type { AppLogger } from '../logger.js';

const MAX_INTERVAL_MS = 2_147_483_647; // Node clamps larger intervals to 1 ms.
const SHUTDOWN_MS = 10_000;

export interface RecoveryLease {
  /** Abort as soon as ownership can no longer be guaranteed. */
  readonly lost: AbortSignal;
  /** Release this acquisition only, even if a worker has since taken over. */
  release(): Promise<void>;
}

export interface RecoveryLeaseProvider {
  /**
   * Acquire exclusive ownership for this name, or return null if held elsewhere.
   * The signal cancels acquisition. After acquisition, keep ownership until
   * release or lease loss, even if this signal is aborted.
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
}

interface Schedule {
  hook: RecoveryHook;
  timer?: ReturnType<typeof setInterval>;
  pass?: Pass;
}

/** Each pass runs one batch. Hooks own their durable cursors and cancellation checks. */
export function createRecoveryRunner(deps: {
  db: Db;
  hooks: readonly RecoveryHook[];
  leases: RecoveryLeaseProvider;
  log: AppLogger;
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
    return { hook: { name, intervalMs, batchSize, run: hook.run.bind(hook) } };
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

  async function runPass(schedule: Schedule, pass: Pass, hookIndex: number): Promise<void> {
    const { hook } = schedule;
    const { signal } = pass.controller;
    let lease: RecoveryLease | null = null;
    try {
      if (signal.aborted) return;
      lease = await leases.tryAcquire(hook.name, signal);
      if (lease === null || signal.aborted || lease.lost.aborted) return;
      pass.lossListener = addAbortListener(lease.lost, () => pass.controller.abort());
      await hook.run({ db, limit: hook.batchSize, signal });
    } catch (error) {
      warn(error, hookIndex, 'recovery pass failed');
    } finally {
      pass.lossListener?.[Symbol.dispose]();
      pass.lossListener = undefined;
      if (lease !== null) {
        try {
          await lease.release();
        } catch (error) {
          warn(error, hookIndex, 'recovery lease release failed');
        }
      }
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
        void Promise.resolve().then(() => runPass(schedule, pass, hookIndex));
      };
      schedule.timer = setInterval(tick, schedule.hook.intervalMs);
      tick();
    });
  }

  function stop(): ReturnType<RecoveryRunner['stop']> {
    if (stopping !== undefined) return stopping;

    const active = schedules.filter(({ pass }) => pass !== undefined);
    if (active.length === 0) {
      stopping = Promise.resolve({ unfinished: [] });
    } else {
      stopping = new Promise((resolve) => {
        const finish = () => {
          clearTimeout(deadline);
          onPassFinished = undefined;
          resolve({
            unfinished: active
              .filter(({ pass }) => pass !== undefined)
              .map(({ hook }) => hook.name),
          });
        };
        const deadline = setTimeout(finish, SHUTDOWN_MS);
        onPassFinished = () => {
          if (active.every(({ pass }) => pass === undefined)) finish();
        };
      });
    }

    for (const schedule of schedules) {
      clearInterval(schedule.timer);
      schedule.timer = undefined;
      const { pass } = schedule;
      if (pass === undefined) continue;
      pass.lossListener?.[Symbol.dispose]();
      pass.lossListener = undefined;
      pass.controller.abort();
    }
    return stopping;
  }

  return { start, stop };
}
