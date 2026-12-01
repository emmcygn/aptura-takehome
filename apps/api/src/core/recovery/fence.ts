import {
  assertRecoveryLease,
  RecoveryLeaseLostError,
  type Db,
  type RecoveryLease,
  type Tx,
} from '@aptura/db';

export interface RecoveryFence {
  /** Short database-only work. A stale lease rolls back the whole transaction. */
  write<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function recoveryFence(
  db: Db,
  lease: RecoveryLease,
  signal: AbortSignal,
  onLost?: () => void,
): RecoveryFence {
  return {
    async write(work) {
      signal.throwIfAborted();
      return db.transaction(
        async (tx) => {
          signal.throwIfAborted();
          const result = await work(tx);
          signal.throwIfAborted();
          try {
            await assertRecoveryLease(tx, lease);
          } catch (error) {
            if (error instanceof RecoveryLeaseLostError) onLost?.();
            throw error;
          }
          signal.throwIfAborted();
          return result;
        },
        { isolationLevel: 'read committed' },
      );
    },
  };
}

const passFences = new WeakMap<AbortSignal, RecoveryFence>();

export function attachRecoveryFence(signal: AbortSignal, fence: RecoveryFence): void {
  passFences.set(signal, fence);
}

export function detachRecoveryFence(signal: AbortSignal): void {
  passFences.delete(signal);
}

/** Use the exact signal supplied to the hook. Forward derived signals to outside I/O only. */
export function recoveryPassFence(signal: AbortSignal): RecoveryFence {
  const fence = passFences.get(signal);
  if (fence === undefined) throw new Error('Recovery pass fence is unavailable');
  return fence;
}
