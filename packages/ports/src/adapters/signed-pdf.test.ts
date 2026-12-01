import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { renderSignedPdf } from './signed-pdf.js';
import { readPdfPages } from './signed-pdf-test-text.js';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const input = {
  contractId: 'built-contract',
  contractText: '1 Οδός Мира. Fees: ₹2,500 (INR) fixed fee.',
  signer: { name: 'Jose\u0301 Илья', email: 'signer@example.test' },
  signedAt: new Date('2026-12-01T12:00:00.000Z'),
};

describe('renderSignedPdf', () => {
  it('has stable bytes and SHA-256 when the host clock changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-02T01:00:00Z'));
      const first = await renderSignedPdf(input);
      vi.setSystemTime(new Date('2026-12-03T02:00:00Z'));
      const second = await renderSignedPdf(input);
      expect(second).toEqual(first);
      expect(createHash('sha256').update(second).digest('hex')).toBe(
        createHash('sha256').update(first).digest('hex'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['api', 'worker'])(
    'ships a usable font and licence in the built %s distribution',
    async (app) => {
      const tmp = await mkdtemp(join(tmpdir(), 'aptura-signed-pdf-'));
      try {
        // Build the real app with its source tree linked into a temporary build
        // directory, then test the shipped files in isolation from node_modules.
        const buildDir = join(tmp, 'build', 'apps', app);
        const migrationDir = join(tmp, 'build', 'packages', 'db');
        const runtime = join(tmp, 'runtime');
        await Promise.all([
          mkdir(buildDir, { recursive: true }),
          mkdir(migrationDir, { recursive: true }),
          mkdir(runtime),
        ]);
        await Promise.all([
          symlink(join(repo, 'apps', app, 'src'), join(buildDir, 'src'), 'dir'),
          symlink(
            join(repo, 'packages', 'db', 'migrations'),
            join(migrationDir, 'migrations'),
            'dir',
          ),
        ]);
        await run(process.execPath, [join(repo, 'apps', app, 'build.mjs')], { cwd: buildDir });

        const dist = join(buildDir, 'dist');
        expect(await readFile(join(dist, 'main.js'), 'utf8')).toContain(
          './signed-pdf-font/DejaVuSans.ttf',
        );
        await mkdir(join(runtime, 'signed-pdf-font'));
        for (const asset of ['DejaVuSans.ttf', 'LICENSE']) {
          await copyFile(
            join(dist, 'signed-pdf-font', asset),
            join(runtime, 'signed-pdf-font', asset),
          );
        }
        expect(await readFile(join(runtime, 'signed-pdf-font', 'LICENSE'), 'utf8')).toContain(
          'Bitstream Vera Fonts Copyright',
        );
        const probe = join(runtime, 'signed-pdf.mjs');
        await run(join(repo, 'apps', app, 'node_modules', '.bin', 'esbuild'), [
          fileURLToPath(new URL('./signed-pdf.ts', import.meta.url)),
          '--bundle',
          '--platform=node',
          '--target=node22',
          '--format=esm',
          '--banner:js=import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
          `--outfile=${probe}`,
        ]);
        const { stdout } = await run(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { renderSignedPdf } from ${JSON.stringify(pathToFileURL(probe).href)};
         const input = JSON.parse(process.argv[1]);
         input.signedAt = new Date(input.signedAt);
         process.stdout.write(await renderSignedPdf(input));`,
            JSON.stringify(input),
          ],
          { cwd: tmp, encoding: 'buffer' },
        );
        const [page] = await readPdfPages(stdout);
        expect(page?.drawn.map(({ text }) => text).join('')).toContain(input.contractText);
        expect(Buffer.from(await renderSignedPdf(input))).toEqual(stdout);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
