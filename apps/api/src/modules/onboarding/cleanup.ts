import { applications, type ProviderOperationKind, type Tx } from '@aptura/db';
import { and, eq, inArray } from 'drizzle-orm';
import type { RecordEvents } from '../../contracts/agreements.js';
import type { ProviderWork, ReadOfferTerms } from '../../contracts/provider-work.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { readProof } from '../../core/pipeline/proof.js';
import { termsChanged, voidContractsForErasure, voidContractWork } from './contracts.js';
import { cancelChecksForErasure, cancelIdentityWork } from './identity.js';
import {
  cleanUpWithProvider,
  endOperationsForErasure,
  lockProviderRows,
  providerUnavailable,
  queueCleanup,
  readLiveOperation,
} from './operations.js';

/** See `cleanUpWithProvider`. If it fails, the queue tries again. */
export function cleanUpOperation(
  { operationId }: { operationId: string },
  { db, env, ports }: Pick<JobContext, 'db' | 'env' | 'ports'>,
): Promise<void> {
  const signal = new AbortController().signal;
  return cleanUpWithProvider({ db, env, ports, signal }, operationId);
}

/**
 * See `ProviderWork.cancelProviderWork` for the locks the caller needs. Another
 * application needs this work if it is in onboarding, ready or staffed, and the
 * expert has no current proof of that kind. Finished proof is never changed.
 * Without a reader, it refuses before it changes anything. The caller must let
 * that error undo its own changes too.
 */
async function cancelProviderWork(
  tx: Tx,
  readOfferTerms: ReadOfferTerms | null,
  { expertId, applicationId }: { expertId: string; applicationId: string },
): Promise<boolean> {
  if (readOfferTerms === null) throw providerUnavailable();
  await lockProviderRows(tx, expertId);
  const open = await tx
    .select({ id: applications.id })
    .from(applications)
    .where(
      and(
        eq(applications.expertId, expertId),
        inArray(applications.status, ['onboarding', 'ready', 'staffed']),
      ),
    );
  if (open.some(({ id }) => id === applicationId)) {
    throw new Error('Save the closed status first');
  }
  const isNeeded = async (kind: ProviderOperationKind) =>
    open.length > 0 && (await readProof(tx, expertId, kind)) === null;

  let contractChanged: boolean;
  if (await isNeeded('contract')) {
    // Unsent work may include the closed application's terms. Sent work is kept.
    contractChanged = await termsChanged(tx, readOfferTerms, { expertId });
  } else {
    const live = await readLiveOperation(tx, expertId, 'contract');
    if (live !== null) await voidContractWork(tx, live, 'application_closed');
    contractChanged = live !== null;
  }
  if (await isNeeded('identity')) return contractChanged;
  const live = await readLiveOperation(tx, expertId, 'identity');
  if (live !== null) await cancelIdentityWork(tx, live);
  return contractChanged || live !== null;
}

/** See `ProviderWork.eraseProviderWork` for the locks the caller needs. */
export async function eraseProviderWork(
  tx: Tx,
  { expertId, recordEvents }: { expertId: string; recordEvents: RecordEvents },
): Promise<void> {
  const operations = await endOperationsForErasure(tx, expertId);
  await voidContractsForErasure(tx, expertId, operations, recordEvents);
  await cancelChecksForErasure(tx, expertId, operations, recordEvents);
  for (const { id } of operations) await queueCleanup(tx, id);
}

/**
 * What other modules use. Pass the real `OfferActions.readCurrentOfferTerms`.
 * With null, it never voids a contract: `termsChanged` changes nothing, and
 * `cancelProviderWork` refuses.
 */
export function createProviderWork(readOfferTerms: ReadOfferTerms | null): ProviderWork {
  return {
    termsChanged: (tx, input) => termsChanged(tx, readOfferTerms, input),
    cancelProviderWork: (tx, input) => cancelProviderWork(tx, readOfferTerms, input),
    eraseProviderWork,
  };
}
