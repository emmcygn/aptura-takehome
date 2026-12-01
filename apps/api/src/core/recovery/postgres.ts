import { setTimeout as sleep } from 'node:timers/promises';
import {
  acquireRecoveryLease,
  releaseRecoveryLease,
  renewRecoveryLease,
  type Db,
} from '@aptura/db';
import { recoveryFence } from './fence.js';
import type { RecoveryLeaseProvider } from './runner.js';

const LEASE_MS = 15_000;
const RENEW_MS = 5_000;

export function postgresRecoveryLeases(db: Db): RecoveryLeaseProvider {
  return {
    async tryAcquire(name, signal) {
      const lease = await acquireRecoveryLease(db, name, LEASE_MS);
      if (lease === null) return null;
      const lost = new AbortController();
      const finished = new AbortController();
      const active = AbortSignal.any([signal, finished.signal]);
      const lose = () => {
        if (!active.aborted) lost.abort();
      };
      const keepAlive = async () => {
        while (!active.aborted) {
          await sleep(RENEW_MS, undefined, { signal: active, ref: false }).catch(() => undefined);
          if (active.aborted) return;
          // A renewal must answer inside the safety margin. A late answer never
          // resumes this pass or authorizes writes from its cancelled signal.
          const deadline = setTimeout(lose, RENEW_MS).unref();
          try {
            if (!(await renewRecoveryLease(db, lease, LEASE_MS))) lose();
          } catch {
            lose();
          } finally {
            clearTimeout(deadline);
          }
          if (lost.signal.aborted) return;
        }
      };
      void keepAlive();
      return {
        lost: lost.signal,
        fence: recoveryFence(db, lease, signal, () => lost.abort()),
        async release() {
          finished.abort();
          return releaseRecoveryLease(db, lease);
        },
      };
    },
  };
}
