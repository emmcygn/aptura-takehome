import type { DemoEnv } from '@aptura/config';
import { demoAllowed } from '../demo.js';
import type { Db } from '@aptura/db';
import { getDemoContractPdfs } from '@aptura/db/seed';
import type { BlobStore } from '@aptura/ports';

const CONTENT_TYPE = 'application/pdf';
const TIMEOUT_MS = 20_000;

/**
 * Saves the seeded contracts' PDFs after the seed commits. Local setup only.
 *
 * It's safe to repeat. Every PDF is checked against the database and storage
 * before anything is written. A different file is never replaced.
 *
 * Storage can't check for a file and save it in one step. If something else
 * saved one in between, it could be replaced. So nothing else may write to
 * this storage during setup.
 */
export async function storeDemoContractPdfs({
  db,
  env,
  blob,
}: {
  db: Db;
  env: DemoEnv;
  blob: Pick<BlobStore, 'get' | 'head' | 'put'>;
}): Promise<void> {
  if (!demoAllowed(env)) throw new Error('Demo PDFs are disabled in production');
  const pdfs = await getDemoContractPdfs(db);
  const isSaved = async ({ storageKey, bytes }: (typeof pdfs)[number]): Promise<boolean> => {
    const found = await blob.head(storageKey, AbortSignal.timeout(TIMEOUT_MS));
    if (found === undefined) return false;
    const matches =
      found.contentType === CONTENT_TYPE &&
      found.sizeBytes === bytes.byteLength &&
      Buffer.from(bytes).equals(await blob.get(storageKey));
    if (!matches) throw new Error('A different file is already saved for a demo PDF');
    return true;
  };

  const missing: (typeof pdfs)[number][] = [];
  for (const pdf of pdfs) {
    if (!(await isSaved(pdf))) missing.push(pdf);
  }
  for (const pdf of missing) {
    await blob.put(pdf.storageKey, pdf.bytes, CONTENT_TYPE, AbortSignal.timeout(TIMEOUT_MS));
    if (!(await isSaved(pdf))) throw new Error('A demo PDF was not saved');
  }
}
