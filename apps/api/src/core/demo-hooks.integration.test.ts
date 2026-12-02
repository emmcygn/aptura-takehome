import { createDb, files } from '@aptura/db';
import { runLocalReset } from '@aptura/db/reset';
import { getDemoContractPdfs, getDemoCvContents } from '@aptura/db/seed';
import { createTestDatabase, loadTestEnv } from '@aptura/db/testing';
import { MemoryBlobStore } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { materializeLocalDemo } from '../reset.js';

it('saves the demo CVs and signed PDFs through the normal reset callback on two full resets', async () => {
  const env = loadTestEnv();
  const database = await createTestDatabase(env.DATABASE_URL);
  const db = createDb(database.url);
  const blob = new MemoryBlobStore();
  const puts = vi.spyOn(blob, 'put');
  const resetEnv = { ...env, SEED_PASSWORD: 'local-reset-test-only' };
  const materialize = () => materializeLocalDemo(db, resetEnv, () => blob);
  try {
    for (let pass = 0; pass < 2; pass++) {
      puts.mockClear();
      await runLocalReset(db, resetEnv, materialize);
      const cvs = await getDemoCvContents(db);
      const pdfs = await getDemoContractPdfs(db);
      expect(cvs.length).toBeGreaterThan(0);
      expect(pdfs.length).toBeGreaterThan(0);
      expect(puts).toHaveBeenCalledTimes(cvs.length + pdfs.length);
      await materialize();
      expect(puts).toHaveBeenCalledTimes(cvs.length + pdfs.length);
      for (const pdf of pdfs) expect(await blob.get(pdf.storageKey)).toEqual(pdf.bytes);
      for (const cv of cvs) {
        const [file] = await db.select().from(files).where(eq(files.id, cv.fileId));
        if (file === undefined) throw new Error('Demo CV reservation is missing');
        expect(file.checkedAt).toBeInstanceOf(Date);
        expect(await blob.get(file.storageKey)).toEqual(cv.bytes);
      }
    }
  } finally {
    await db.$client.end();
    await database.drop();
  }
});
