import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { smallPdf } from './file-test-fixtures.js';

const run = promisify(execFile);
const cwd = fileURLToPath(new URL('../../..', import.meta.url));
const options = { cwd, timeout: 22_000, killSignal: 'SIGKILL' } as const;

it('checks a PDF in a real worker from a Node process running source through tsx', async () => {
  const { stdout, stderr } = await run(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { verifyUploadInWorker } from './src/core/files/verify-upload.ts';
      const pdf = Buffer.from('${smallPdf().toString('base64')}', 'base64');
      console.log(await verifyUploadInWorker(pdf, 'application/pdf', pdf.length, AbortSignal.timeout(20_000)));`,
    ],
    options,
  );
  expect(stdout.trim()).toBe('valid');
  expect(stderr).toBe('');
});

it('checks a damaged PDF with a large NUL-filled stream within the real worker heap', async () => {
  const { stdout, stderr } = await run(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { verifyUploadInWorker } from './src/core/files/verify-upload.ts';
      const base = Buffer.from('${smallPdf().toString('base64')}', 'base64');
      const payload = Buffer.alloc(8 * 1024 * 1024);
      const pdf = Buffer.concat([
        base.subarray(0, base.indexOf('xref')),
        Buffer.from('4 0 obj\\n<< /Length ' + payload.length + ' >>\\nstream\\n'),
        payload, Buffer.from('\\nendstream\\nendobj\\nstartxref\\n0\\n%%EOF\\n'),
      ]);
      console.log(await verifyUploadInWorker(pdf, 'application/pdf', pdf.length, AbortSignal.timeout(20_000)));`,
    ],
    options,
  );
  expect(stdout.trim()).toBe('valid');
  expect(stderr).toBe('');
});

it('excludes esbuild and the source worker path from every production output', async () => {
  await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
      import { buildApi } from './build.mjs';
      const { metafile, outputFiles } = await buildApi({ write: false });
      assert.ok(!Object.keys(metafile.outputs).some(path => path.includes('check-local-cvs')));
      const local = await buildApi({ write: false, includeLocalChecker: true });
      assert.ok(Object.keys(local.metafile.outputs).some(path => path.endsWith('/check-local-cvs.js')));
      assert.ok(Object.keys(metafile.inputs).some(path => path.endsWith('/verify-upload.ts')));
      for (const output of Object.values(metafile.outputs)) {
        assert.ok(!Object.keys(output.inputs).some(path => /(?:^|\\/)(?:esbuild|@esbuild)(?:\\/|@)/.test(path)));
        assert.ok(!output.imports.some(({ path }) => /^(?:esbuild|tsx)(?:\\/|$)/.test(path)));
      }
      for (const output of outputFiles.filter(({ path }) => path.endsWith('.js'))) {
        assert.ok(!/["']\\.\\/verify-upload-worker\\.ts["']|SOURCE_BUNDLE_TIMEOUT/.test(output.text));
      }`,
    ],
    options,
  );
});
