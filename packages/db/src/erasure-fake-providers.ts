import { eq, inArray } from 'drizzle-orm';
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
  // Detach pending uploads in the same transaction. An immediate deletion is
  // useful, but a PUT already in flight can still arrive after it.
  const pending = await tx
    .update(fakePdfArtifacts)
    .set({ envelopeRef: null, canPromote: false })
    .where(
      inArray(
        fakePdfArtifacts.envelopeRef,
        deleted.map(({ ref }) => ref),
      ),
    )
    .returning({ storageKey: fakePdfArtifacts.storageKey });

  const keys = deleted.flatMap(({ value }) =>
    typeof value === 'object' &&
    value !== null &&
    'signedPdfKey' in value &&
    typeof value.signedPdfKey === 'string'
      ? [value.signedPdfKey]
      : [],
  );
  const pendingKeys = pending.map(({ storageKey }) => storageKey);
  if (keys.length === 0) return pendingKeys;

  const filed = await tx
    .select({ storageKey: files.storageKey })
    .from(files)
    .where(inArray(files.storageKey, keys));
  const filedKeys = new Set(filed.map((row) => row.storageKey));
  const orphaned = [...new Set(keys)].filter((key) => !filedKeys.has(key));
  if (orphaned.length > 0) {
    const now = new Date();
    await tx
      .insert(fakePdfArtifacts)
      .values(
        orphaned.map((storageKey) => ({
          storageKey,
          uploadUntil: now,
          nextCleanupAt: now,
          canPromote: false,
          retryDelete: false,
        })),
      )
      .onConflictDoNothing();
  }
  return [...pendingKeys, ...orphaned];
}
