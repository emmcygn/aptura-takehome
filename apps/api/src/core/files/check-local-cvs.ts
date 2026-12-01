import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { UPLOAD_LIMITS } from '@aptura/ports';
import { pdfHeader } from './check-pdf.js';
import { verifyUploadInWorker } from './verify-upload.js';
import type { UploadInspection } from './check-upload.js';

const formatTypes = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
type Format = keyof typeof formatTypes;
type Outcome = UploadInspection | 'wrong_format' | 'too_large' | 'unavailable' | 'unreadable';

function counts(): Record<Outcome, number> {
  return {
    valid: 0,
    invalid: 0,
    encrypted_pdf: 0,
    wrong_format: 0,
    too_large: 0,
    unavailable: 0,
    unreadable: 0,
  };
}

async function inspectFile(path: string, format: Format): Promise<Outcome> {
  let bytes: Buffer;
  try {
    // Do not follow a symlink or wait on a FIFO swapped in after enumeration.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return 'unreadable';
      const limit = UPLOAD_LIMITS['staging/cv/'].maxBytes;
      const prefix = Buffer.alloc(Math.min(stat.size, 1040));
      const read = async (buffer: Buffer, offset: number): Promise<boolean> => {
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (bytesRead === 0) return false;
          offset += bytesRead;
        }
        return true;
      };
      if (!(await read(prefix, 0))) return 'unreadable';
      const matches =
        format === 'pdf' ? pdfHeader(prefix) !== null : prefix.subarray(0, 4).equals(zipSignature);
      if (!matches) return 'wrong_format';
      if (stat.size > limit) return 'too_large';

      bytes = Buffer.alloc(stat.size + 1);
      prefix.copy(bytes);
      if (await read(bytes, prefix.length)) return 'unreadable';
      if ((await file.stat()).size !== stat.size) return 'unreadable';
      bytes = bytes.subarray(0, stat.size);
    } finally {
      await file.close();
    }
  } catch {
    return 'unreadable';
  }

  try {
    return await verifyUploadInWorker(
      bytes,
      formatTypes[format],
      bytes.length,
      AbortSignal.timeout(20_000),
    );
  } catch {
    return 'unavailable';
  }
}

const zipSignature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const totals = { pdf: counts(), docx: counts(), unreadable_directories: 0 };

async function scan(directory: string): Promise<void> {
  try {
    if (!(await lstat(directory)).isDirectory()) {
      totals.unreadable_directories++;
      return;
    }
    for await (const entry of await opendir(directory)) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await scan(path);
      } else if (entry.isFile()) {
        const extension = extname(entry.name).toLowerCase();
        const format = extension === '.pdf' ? 'pdf' : extension === '.docx' ? 'docx' : undefined;
        if (format !== undefined) totals[format][await inspectFile(path, format)]++;
      }
    }
  } catch {
    totals.unreadable_directories++;
  }
}

try {
  const { positionals } = parseArgs({ allowPositionals: true, strict: true });
  if (positionals.length === 0) throw new Error('Missing directories');
  for (const directory of positionals) await scan(resolve(directory));
  console.log(JSON.stringify(totals));
} catch {
  console.error('Usage: node dist/check-local-cvs.js DIRECTORY [DIRECTORY ...]');
  process.exitCode = 2;
}
