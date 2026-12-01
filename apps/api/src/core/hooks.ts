import { validRecoveryHookName, type Db, type Tx } from '@aptura/db';
import type { EnqueueErasureCleanup } from './erasure-cleanup.js';
import type { AppDeps } from '../deps.js';

export type RecoveryHook = {
  name: string;
  intervalMs: number;
  batchSize: number;
  run(input: { db: Db; limit: number; signal: AbortSignal }): Promise<void>;
};

export type ErasureInput = Readonly<{
  expertId: string;
  keepSignedContracts: boolean;
  approvedSignedContractIds: readonly string[];
}>;

export type ErasureHook = (
  tx: Tx,
  input: { expertId: string; keepSignedContracts: boolean },
) => Promise<void>;

export type NamedErasureHook = {
  name: string;
  /** Read-only discovery. Recheck any mutable links under the ordered locks before writing. */
  discoverUsers?(
    tx: Pick<Tx, 'select' | 'selectDistinct'>,
    input: ErasureInput,
  ): Promise<{
    update?: readonly string[];
    share?: readonly string[];
    keyShare?: readonly string[];
  }>;
  run(tx: Tx, input: ErasureInput & { enqueueCleanup: EnqueueErasureCleanup }): Promise<void>;
};

export type DemoCv = { fileId: string; bytes: Uint8Array; contentType: string };

export interface DemoHook {
  cvContents?(): Promise<readonly DemoCv[]>;
  afterCoreSeed?(input: { db: Db }): Promise<void>;
}

export type NamedDemoHook = DemoHook & { name: string };

export type ModuleHooks = {
  recovery?: readonly {
    name: string;
    bind(input: Pick<AppDeps, 'env' | 'ports' | 'seams'>): RecoveryHook['run'];
    intervalMs: number;
    batchSize: number;
  }[];
  erasure?: readonly NamedErasureHook[];
  demo?: readonly {
    name: string;
    bind(input: { db: Db; readCoreDemoCvs(): Promise<readonly DemoCv[]> }): DemoHook;
  }[];
};

export function validateHookNames(hooks: readonly { name: string }[]) {
  const names = new Set<string>();
  for (const { name } of hooks) {
    if (!validRecoveryHookName(name)) throw new Error('Invalid hook name');
    if (names.has(name)) throw new Error('Duplicate recovery hook name');
    names.add(name);
  }
}

export function validateRecoveryHooks(
  hooks: readonly Pick<RecoveryHook, 'name' | 'intervalMs' | 'batchSize'>[],
) {
  validateHookNames(hooks);
  for (const { intervalMs, batchSize } of hooks) {
    if (
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1_000 ||
      intervalMs > 86_400_000 ||
      !Number.isSafeInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > 1_000
    )
      throw new Error('Invalid recovery hook schedule');
  }
}
