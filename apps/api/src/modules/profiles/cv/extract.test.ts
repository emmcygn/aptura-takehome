import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { textPdf } from './cv-fixtures.js';
import { ExtractBusyError, extractCvText, extractQueueDepth } from './extract.js';
import { CV_EXTRACT_QUEUE, CV_LIMITS } from './limits.js';
import { quoteFinder } from './text.js';

const PDF = 'application/pdf';
const TEXT = 'text/plain';
const LINES = ['Sam Example, made-up senior biostatistician', 'Skills: SQL and Excel (advanced)'];

const read = (bytes: Uint8Array, type: string, signal = AbortSignal.timeout(20_000)) =>
  extractCvText(bytes, type, signal);
const text = (value: string) => read(Buffer.from(value), TEXT);

describe('reading CV text', () => {
  it('reads a text file', async () => {
    const result = await text(LINES.join('\r\n'));
    expect(result).toEqual({
      ok: true,
      text: LINES.join('\n'),
      truncated: false,
      coverage: { pages: null, unreadablePages: [], partial: false },
    });
  });

  it('reads a PDF, keeps its pages apart and can find a quote in it', async () => {
    const result = await read(textPdf([LINES, ['Second page with more work']]), PDF);
    if (!result.ok) throw new Error(result.code);
    expect(result.coverage).toEqual({ pages: 2, unreadablePages: [], partial: false });
    expect(result.text.split('\f')).toHaveLength(2);
    expect(quoteFinder(result.text)('SQL and Excel (advanced)', 'skills')).not.toBeNull();
    expect(quoteFinder(result.text)('(advanced) Second page', 'skills')).toBeNull();
  });

  it('says which pages had no text', async () => {
    const result = await read(textPdf([LINES, []]), PDF);
    expect(result).toMatchObject({
      ok: true,
      coverage: { pages: 2, unreadablePages: [2], partial: true },
    });
  });

  it('refuses files it cannot read, each with its own reason', async () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const encrypted = textPdf([LINES], '/Encrypt << /Filter /Standard /V 1 /R 2 /P -1 >>');
    const results = {
      docx: await read(Buffer.from('PK'), docx),
      scan: await read(textPdf([[]]), PDF),
      encrypted: await read(encrypted, PDF),
      broken: await read(textPdf([LINES]).subarray(0, 200), PDF),
      notPdf: await read(Buffer.from('hello'), PDF),
      pdfAsText: await read(textPdf([LINES]), TEXT),
      badUtf8: await read(Buffer.from([0xff, 0xfe, 0x41]), TEXT),
      empty: await text('   '),
      pages: await read(textPdf(Array.from({ length: CV_LIMITS.pages + 1 }, () => LINES)), PDF),
      bytes: await read(new Uint8Array(CV_LIMITS.bytes + 1), PDF),
      chars: await text('word '.repeat(CV_LIMITS.chars / 5 + 10)),
      rawChars: await text(`${LINES[0]}${' '.repeat(CV_LIMITS.rawChars)}`),
    };
    const codes = Object.entries(results).map(([name, r]) => [name, r.ok ? 'read' : r.code]);
    expect(Object.fromEntries(codes)).toEqual({
      docx: 'type_mismatch',
      scan: 'no_text',
      encrypted: 'encrypted',
      broken: 'corrupt',
      notPdf: 'corrupt',
      pdfAsText: 'type_mismatch',
      badUtf8: 'corrupt',
      empty: 'no_text',
      pages: 'too_many_pages',
      bytes: 'too_large',
      chars: 'too_large',
      rawChars: 'too_large',
    });
  });

  it('reads one file at a time, and the next waits its turn instead of being refused', async () => {
    const first = text(LINES.join('\n'));
    const second = text(LINES.join('\n'));
    expect(extractQueueDepth()).toEqual({ running: 1, waiting: 1 });
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toMatchObject({ ok: true });
    expect(extractQueueDepth()).toEqual({ running: 0, waiting: 0 });
  });

  it('says busy, without reading, when the queue is full or the wait is too long', async () => {
    const saved = { ...CV_EXTRACT_QUEUE };
    try {
      CV_EXTRACT_QUEUE.waiting = 1;
      const first = text(LINES.join('\n'));
      const second = text(LINES.join('\n'));
      await expect(text('a third')).rejects.toBeInstanceOf(ExtractBusyError);
      await expect(Promise.all([first, second])).resolves.toMatchObject([
        { ok: true },
        { ok: true },
      ]);

      CV_EXTRACT_QUEUE.waitMs = 1;
      const slow = text(LINES.join('\n'));
      await expect(text('too late')).rejects.toBeInstanceOf(ExtractBusyError);
      await expect(slow).resolves.toMatchObject({ ok: true });
      expect(extractQueueDepth()).toEqual({ running: 0, waiting: 0 });
    } finally {
      Object.assign(CV_EXTRACT_QUEUE, saved);
    }
  });

  it('stops when the job is cancelled', async () => {
    const stop = new AbortController();
    const pending = read(Buffer.from(LINES.join('\n')), TEXT, stop.signal);
    stop.abort();
    // It hadn't started on the file, so this says nothing about the file.
    await expect(pending).rejects.toBeInstanceOf(ExtractBusyError);
    await expect(text(LINES.join('\n'))).resolves.toMatchObject({ ok: true });
  });
});

it('still reads a PDF when the thread is bundled the way the worker build does it', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'aptura-cv-extract-'));
  let worker: Worker | undefined;
  try {
    const outfile = join(folder, 'extract-worker.mjs');
    await build({
      entryPoints: [fileURLToPath(new URL('./extract-worker.ts', import.meta.url))],
      outfile,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      logLevel: 'silent',
      // Keep this the same as in apps/worker/build.mjs.
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
    });
    const thread = new Worker(outfile, { env: {}, execArgv: [], stdout: true, stderr: true });
    worker = thread;
    const reply = await new Promise<unknown>((resolve, reject) => {
      thread.once('error', reject);
      thread.on('message', (message: unknown) => {
        if (message === 'ready') {
          thread.postMessage({ bytes: new Uint8Array(textPdf([LINES])), contentType: PDF });
        } else resolve(message);
      });
    });
    expect(reply).toMatchObject({ ok: true, coverage: { pages: 1 } });
  } finally {
    await worker?.terminate();
    await rm(folder, { recursive: true, force: true });
  }
});
