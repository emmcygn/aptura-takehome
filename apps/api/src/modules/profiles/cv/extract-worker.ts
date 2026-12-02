import { Buffer } from 'node:buffer';
import { parentPort } from 'node:worker_threads';
import { getDocumentProxy } from 'unpdf';
import { EncryptedPdfError, isPdf } from '../../../core/files/check-pdf.js';
import type { ExtractResult } from '../../../talent/types.js';
import { CV_LIMITS } from './limits.js';
import { cleanCvText } from './text.js';

/*
 * Runs in its own thread (see `extract.ts`), and reads one untrusted file. Only
 * fixed codes and the text leave this thread. It must not log, fetch or write
 * anything.
 */

const failed = (code: Extract<ExtractResult, { ok: false }>['code']): ExtractResult => ({
  ok: false,
  code,
});

function finish(raw: string, pages: number | null, unreadablePages: number[]): ExtractResult {
  const text = cleanCvText(raw);
  if (text.length > CV_LIMITS.chars) return failed('too_large');
  if ((text.match(/\p{L}/gu) ?? []).length < CV_LIMITS.minLetters) return failed('no_text');
  return {
    ok: true,
    text,
    // Too much text is refused above, and never cut short.
    truncated: false,
    coverage: { pages, unreadablePages, partial: unreadablePages.length > 0 },
  };
}

function readText(bytes: Uint8Array): ExtractResult {
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return failed('corrupt');
  }
  if (raw.trimStart().startsWith('%PDF-') || raw.includes('\0')) return failed('type_mismatch');
  return raw.length > CV_LIMITS.rawChars ? failed('too_large') : finish(raw, null, []);
}

async function readPdf(bytes: Uint8Array): Promise<ExtractResult> {
  // pdf.js opens a file whose password is blank, so check for encryption first.
  // It also refuses files that aren't valid PDFs, or that expand too much.
  try {
    if (!isPdf(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))) {
      return failed('corrupt');
    }
  } catch (error) {
    return failed(error instanceof EncryptedPdfError ? 'encrypted' : 'corrupt');
  }
  try {
    const pdf = await getDocumentProxy(bytes, {
      // Text only: no fonts, system files, network or WebAssembly.
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      useWasm: false,
      stopAtErrors: true,
      maxImageSize: 1,
      verbosity: 0,
    });
    // Check this before reading any page.
    if (pdf.numPages > CV_LIMITS.pages) return failed('too_many_pages');
    const pages: string[] = [];
    const unreadable: number[] = [];
    let size = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      let text = '';
      for (const item of items) {
        if (!('str' in item)) continue;
        // A form feed from the file can't be used as a page break.
        const part = item.str.replaceAll('\f', ' ') + (item.hasEOL ? '\n' : '');
        size += part.length;
        if (size > CV_LIMITS.rawChars) return failed('too_large');
        text += part;
      }
      if (/\p{L}/u.test(text)) pages.push(text);
      else unreadable.push(number);
    }
    return finish(pages.join('\f'), pdf.numPages, unreadable);
  } catch (error) {
    const isLocked = error instanceof Error && error.name === 'PasswordException';
    return failed(isLocked ? 'encrypted' : 'corrupt');
  }
}

const port = parentPort;
if (port === null) throw new Error('CV extraction requires a worker thread');
port.once('message', (input: unknown) => {
  const { bytes, contentType } = input as { bytes: Uint8Array; contentType: string };
  void (async () => {
    let result: ExtractResult;
    if (contentType === 'text/plain') result = readText(bytes);
    else if (contentType === 'application/pdf') result = await readPdf(bytes);
    else result = failed('type_mismatch');
    port.postMessage(result);
    port.close();
  })();
});
port.postMessage('ready');
