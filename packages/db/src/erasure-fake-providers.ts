import { eq, inArray } from 'drizzle-orm';
import type { Tx } from './client.js';
import { fakeProviderStates, files } from './schema/index.js';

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
    .returning({ value: fakeProviderStates.value });

  const keys = deleted.flatMap(({ value }) =>
    typeof value === 'object' &&
    value !== null &&
    'signedPdfKey' in value &&
    typeof value.signedPdfKey === 'string'
      ? [value.signedPdfKey]
      : [],
  );
  if (keys.length === 0) return [];

  const filed = await tx
    .select({ storageKey: files.storageKey })
    .from(files)
    .where(inArray(files.storageKey, keys));
  const filedKeys = new Set(filed.map((row) => row.storageKey));
  return keys.filter((key) => !filedKeys.has(key));
}
