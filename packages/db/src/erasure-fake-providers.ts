import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import type { Tx } from './client.js';
import { fakePdfArtifacts, fakeProviderStates, files } from './schema/index.js';

/**
 * Delete what the fake identity and e-sign providers hold about an expert.
 * Returns reserved and signed PDF keys with no `files` row. PDFs with a row
 * follow the rules for `files`, including the legal hold on signed contracts.
 * Delete the state and collect its keys in the enclosing erasure transaction.
 */
export async function eraseFakeProviderStates(tx: Tx, expertId: string): Promise<string[]> {
  const deleted = await tx
    .delete(fakeProviderStates)
    .where(eq(fakeProviderStates.expertId, expertId))
    .returning({ ref: fakeProviderStates.ref, value: fakeProviderStates.value });

  if (deleted.length === 0) return [];
  // Fence pending uploads in the erasure transaction. The PDF worker owns
  // deletion and repeats its check for a PUT already in flight.
  const filedArtifact = tx
    .select({ id: files.id })
    .from(files)
    .where(eq(files.storageKey, fakePdfArtifacts.storageKey));
  const pending = await tx
    .update(fakePdfArtifacts)
    .set({
      cleanupRef: sql`${fakePdfArtifacts.envelopeRef}`,
      envelopeRef: null,
      canPromote: false,
      nextCleanupAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        inArray(
          fakePdfArtifacts.envelopeRef,
          deleted.map(({ ref }) => ref),
        ),
        notExists(filedArtifact),
      ),
    )
    .returning({ storageKey: fakePdfArtifacts.storageKey });

  const signed = new Map<string, string>();
  for (const { ref, value } of deleted) {
    if (
      typeof value === 'object' &&
      value !== null &&
      'signedPdfKey' in value &&
      typeof value.signedPdfKey === 'string' &&
      value.signedPdfKey.startsWith('document/contracts/')
    ) {
      signed.set(value.signedPdfKey, ref);
    }
  }
  const pendingKeys = pending.map(({ storageKey }) => storageKey);
  if (signed.size === 0) return pendingKeys;

  const filed = await tx
    .select({ storageKey: files.storageKey })
    .from(files)
    .where(inArray(files.storageKey, [...signed.keys()]));
  const filedKeys = new Set(filed.map(({ storageKey }) => storageKey));
  const orphaned = [...signed].filter(([storageKey]) => !filedKeys.has(storageKey));
  if (orphaned.length > 0) {
    await tx
      .insert(fakePdfArtifacts)
      .values(
        orphaned.map(([storageKey, cleanupRef]) => ({
          storageKey,
          cleanupRef,
          uploadUntil: sql`clock_timestamp()`,
          nextCleanupAt: sql`clock_timestamp()`,
          canPromote: false,
          retryDelete: false,
        })),
      )
      .onConflictDoNothing();
  }
  return [...new Set([...pendingKeys, ...orphaned.map(([key]) => key)])];
}
