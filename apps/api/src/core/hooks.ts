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
  /**
   * Read-only discovery for both steps. This input has no actorUserId. Core
   * includes the actor with KEY SHARE and merges all declared user lock modes.
   * Include every FK parent user and every user named in beforeErase events.
   * Neither step may call helpers that lock a late user or strengthen a user lock.
   * Each step must recheck the links it discovered before its own writes,
   * without taking banned locks. If a link changed, abort.
   */
  discoverUsers?(
    tx: Pick<Tx, 'select' | 'selectDistinct'>,
    input: ErasureInput,
  ): Promise<{
    update?: readonly string[];
    share?: readonly string[];
    keyShare?: readonly string[];
  }>;
  /**
   * Strand 1 owns this single slot. On first erasure, after user locks and
   * validation, apply staffing and application transitions and record their
   * events before core anonymizes the expert. One owner keeps separate hooks
   * from taking the same groups in reverse order.
   *
   * Before the first write, plan and lock every non-null FK parent of any row
   * updated more than once in this transaction, including by core or run, even
   * for unchanged keys. Postgres can recheck those keys on a later update. Use
   * at least KEY SHARE at each parent's place in the lock order. Lock the expert profile FOR NO KEY UPDATE
   * before applications, lock repeated rows by ID and leave signals to core.
   * Recheck discovered links after taking the planned locks. If a link changed,
   * abort. A normal error is not retried automatically. The hook owner must
   * arrange to retry the whole erasure in a fresh transaction with rediscovery.
   *
   * Event payloads contain only IDs and fixed values. Keep outside work in
   * queued handlers, which must recheck whether the expert has been erased.
   * Before release, check already-erased experts for active staffing or open
   * applications. The first-erasure gate skips those experts.
   */
  beforeErase?(
    tx: Tx,
    input: ErasureInput & { readonly actorUserId: string | null },
  ): Promise<void>;
  /**
   * Scrub module data and queue cleanup after core writes, including on repeat
   * erasure. Core already holds signal locks. Do not acquire locks on shared rows
   * earlier than integrity signals, including through FKs or triggers. A second
   * update to a row can recheck its unchanged FKs, even on repeat erasure. Put work
   * that needs those rows in beforeErase or a separate transaction (e.g. a job).
   */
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
    /** Leave the hook unscheduled when this says no, e.g. behind a feature flag. */
    enabled?(env: AppDeps['env']): boolean;
  }[];
  erasure?: readonly NamedErasureHook[];
  demo?: readonly {
    name: string;
    bind(input: {
      db: Db;
      readCoreDemoCvs(): Promise<readonly DemoCv[]>;
      /** Absent in callers that seed without settings; treat that as every flag off. */
      env?: AppDeps['env'];
    }): DemoHook;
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

export function validateErasureHooks(hooks: readonly NamedErasureHook[]) {
  validateHookNames(hooks);
  const earlyHooks = hooks.filter((hook) => hook.beforeErase !== undefined);
  if (earlyHooks.length > 1) throw new Error('Only one erasure hook may define beforeErase');
  return earlyHooks[0];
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
