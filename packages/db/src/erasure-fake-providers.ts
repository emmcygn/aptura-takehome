import { eq, inArray } from 'drizzle-orm';
import type { Db, Tx } from './client.js';
import { fakeProviderStates, files } from './schema/index.js';

/**
 * Delete what the fake identity and e-sign providers hold about an expert.
 * Returns the signed PDFs no `files` row knows about (signed, but never filed
 * by the app). PDFs with a row are covered by the rules for `files`, including
 * the legal hold on signed contracts, so they are left out here.
 */
export async function eraseFakeProviderStates(tx: Db | Tx, expertId: string): Promise<string[]> {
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
