import type { Db, Tx } from '@aptura/db';

export type RecoveryHook = {
  name: string;
  intervalMs: number;
  batchSize: number;
  run(input: { db: Db; limit: number; signal: AbortSignal }): Promise<void>;
};

export type ErasureHook = (
  tx: Tx,
  input: { expertId: string; keepSignedContracts: boolean },
) => Promise<void>;

export type DemoCv = { fileId: string; bytes: Uint8Array; contentType: string };

export interface DemoHook {
  cvContents?(): Promise<readonly DemoCv[]>;
  afterCoreSeed?(input: { db: Db }): Promise<void>;
}
