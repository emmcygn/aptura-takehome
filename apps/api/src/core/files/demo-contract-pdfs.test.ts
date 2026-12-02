import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { contracts, contractTemplateVersions, createDb, files, users, type Db } from '@aptura/db';
import { getDemoContractPdfs, seed } from '@aptura/db/seed';
import { createTestDatabase, loadTestEnv, type TestDatabase } from '@aptura/db/testing';
import { MemoryBlobStore } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestApp, TestBrowser } from '../../testing/app.js';
import { storeDemoContractPdfs } from './demo-contract-pdfs.js';

// The API doesn't depend on pdf-lib, so this uses the copy in `ports`.
const { PDFDocument } = createRequire(
  new URL('../../../../../packages/ports/package.json', import.meta.url),
)('pdf-lib') as {
  PDFDocument: { load: (bytes: Uint8Array) => Promise<{ getPageCount: () => number }> };
};

const PASSWORD = 'demo-pdf-test-password';
const SIGNERS = [
  'ines.castillo@example.com',
  'jonas.weber@example.com',
  'keiko.tanaka@example.com',
  'liora.venn@example.com',
  'mirela.stone@example.com',
  'niko.arlen@example.com',
  'priya.noll@example.com',
  'soren.quill@example.com',
  'tamsin.vale@example.com',
];
const env = loadTestEnv();
let database: TestDatabase;
let db: Db;

beforeAll(async () => {
  database = await createTestDatabase(env.DATABASE_URL);
  db = createDb(database.url, { max: 4 });
  await seed(db, { password: PASSWORD });
});
afterAll(async () => {
  await db.$client.end();
  await database.drop();
});

const signed = () =>
  db
    .select({
      email: users.email,
      contract: contracts,
      file: files,
      body: contractTemplateVersions.body,
    })
    .from(contracts)
    .innerJoin(users, eq(users.id, contracts.expertId))
    .innerJoin(files, eq(files.id, contracts.signedFileId))
    .innerJoin(
      contractTemplateVersions,
      eq(contractTemplateVersions.id, contracts.templateVersionId),
    )
    .orderBy(users.email);

const save = (blob: MemoryBlobStore, testEnv = env) =>
  storeDemoContractPdfs({ db, env: testEnv, blob });

it('makes each PDF from its own contract, and says nobody signed it', async () => {
  const pdfs = new Map((await getDemoContractPdfs(db)).map((pdf) => [pdf.storageKey, pdf.bytes]));
  const rows = await signed();
  expect(rows.map(({ email }) => email)).toEqual(SIGNERS);
  expect(pdfs.size).toBe(SIGNERS.length);

  for (const { contract, file, body } of rows) {
    const bytes = pdfs.get(file.storageKey);
    if (bytes === undefined) throw new Error('Missing demo PDF');
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(file).toMatchObject({ sizeBytes: bytes.byteLength, sha256: hash });
    expect(contract.signedSha256).toBe(hash);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);

    // Its text isn't compressed. Joining its lines gives back the exact words.
    const drawn = [
      ...Buffer.from(bytes)
        .toString('latin1')
        .matchAll(/^\((.*)\) Tj T\*$/gm),
    ]
      .map(([, line]) => (line ?? '').replaceAll(/\\([\\()])/g, '$1'))
      .join(' ');
    const words = (text: string) => text.replace(/\s+/g, ' ').trim();
    const merge = contract.mergeData as Record<string, string>;
    const text = body.replaceAll(/\{\{([a-z_]+)\}\}/g, (_, field: string) => merge[field] ?? '?');
    expect(text).not.toContain('?');
    expect(words(drawn)).toBe(
      words(`SEEDED DEMO DATA. Made-up agreement. Nobody signed this document. ${text}`),
    );
  }
});

it('opens for its own expert and ops, but not for another expert', async () => {
  const blob = new MemoryBlobStore();
  await save(blob);
  const target = createTestApp(db, { ports: { blob } });
  const links = vi.spyOn(blob, 'presignDownload');
  try {
    const rows = await signed();
    const ops = new TestBrowser(target);
    expect((await ops.signIn('ops', 'olivia.park@aptura.test', PASSWORD)).status).toBe(200);
    for (const { email, contract, file } of rows) {
      const expert = new TestBrowser(target);
      expect((await expert.signIn('expert', email, PASSWORD)).status).toBe(200);
      const view = (browser: TestBrowser, site: 'expert' | 'ops', contractId: string) =>
        browser.mutate<{ url: string }>(site, 'files.viewContractPdf', { contractId });

      for (const [browser, site] of [
        [expert, 'expert'],
        [ops, 'ops'],
      ] as const) {
        links.mockClear();
        const opened = await view(browser, site, contract.id);
        expect(opened.status).toBe(200);
        expect(opened.data?.url).toEqual(expect.any(String));
        expect(links.mock.calls.map(([key]) => key)).toEqual([file.storageKey]);
        // What that link points to is there, and it's exactly the saved PDF.
        const stored = await blob.get(file.storageKey);
        expect(createHash('sha256').update(stored).digest('hex')).toBe(contract.signedSha256);
        expect(await blob.head(file.storageKey)).toEqual({
          sizeBytes: file.sizeBytes,
          contentType: 'application/pdf',
        });
      }

      const other = rows.find((row) => row.email !== email);
      if (other === undefined) throw new Error('Missing another contract');
      links.mockClear();
      const refused = await view(expert, 'expert', other.contract.id);
      expect(refused).toMatchObject({
        status: 404,
        error: { data: { reason: 'file_not_found' } },
      });
      expect(links).not.toHaveBeenCalled();
    }
  } finally {
    await target.app.close();
  }
});

it('is safe to repeat, and adds back only what is missing', async () => {
  const blob = new MemoryBlobStore();
  const puts = vi.spyOn(blob, 'put');
  await save(blob);
  expect(puts).toHaveBeenCalledTimes(SIGNERS.length);
  puts.mockClear();
  await save(blob);
  expect(puts).not.toHaveBeenCalled();

  const [first] = await getDemoContractPdfs(db);
  if (first === undefined) throw new Error('Missing demo PDF');
  await blob.delete(first.storageKey);
  await save(blob);
  expect(puts.mock.calls.map(([key]) => key)).toEqual([first.storageKey]);
  expect(await blob.get(first.storageKey)).toEqual(first.bytes);
});

it.each(['different bytes', 'different bytes of the same size', 'a different type'])(
  'writes nothing if a saved file has %s',
  async (problem) => {
    const blob = new MemoryBlobStore();
    const last = (await getDemoContractPdfs(db)).at(-1);
    if (last === undefined) throw new Error('Missing demo PDF');
    const sameSize = last.bytes.slice();
    sameSize[sameSize.length - 1] = (sameSize.at(-1) ?? 0) ^ 1;
    const body =
      problem === 'different bytes'
        ? Buffer.from('something else')
        : problem === 'a different type'
          ? last.bytes
          : sameSize;
    const type = problem === 'a different type' ? 'text/plain' : 'application/pdf';
    await blob.put(last.storageKey, body, type);
    const puts = vi.spyOn(blob, 'put');
    await expect(save(blob)).rejects.toThrow('A different file is already saved');
    expect(puts).not.toHaveBeenCalled();
    expect(Buffer.from(await blob.get(last.storageKey))).toEqual(Buffer.from(body));
  },
);

it('refuses production before it reads the database or storage', async () => {
  const select = vi.fn();
  const head = vi.fn();
  await expect(
    storeDemoContractPdfs({
      db: { select } as unknown as Db,
      env: { ...env, NODE_ENV: 'production' },
      blob: { head } as unknown as MemoryBlobStore,
    }),
  ).rejects.toThrow('Demo PDFs are disabled in production');
  expect(select).not.toHaveBeenCalled();
  expect(head).not.toHaveBeenCalled();
});
