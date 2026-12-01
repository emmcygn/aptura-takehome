import { MemoryBlobStore } from '@aptura/ports';
import { connectBoundedUploadReader } from './bounded-reader.js';

export const PDF = 'application/pdf';

export function smallPdf(): Buffer {
  const header = '%PDF-1.4\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>\nendobj\n',
  ];
  let offset = header.length;
  const entries = objects.map((object) => {
    const entry = String(offset).padStart(10, '0') + ' 00000 n \n';
    offset += object.length;
    return entry;
  });
  return Buffer.from(
    header +
      objects.join('') +
      'xref\n0 4\n0000000000 65535 f \n' +
      entries.join('') +
      'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' +
      offset +
      '\n%%EOF\n',
  );
}

// Keep an independent byte snapshot so tests fail if confirmation calls the
// legacy, unbounded get method rather than the connected reader.
export class BoundedTestBlob extends MemoryBlobStore {
  private readonly snapshots = new Map<string, Uint8Array>();

  constructor(connect = true) {
    super();
    if (connect) connectBoundedUploadReader(this, this.readBounded);
  }

  readonly readBounded = async (
    key: string,
    { maxBytes, signal }: { maxBytes: number; signal: AbortSignal },
  ) => {
    signal.throwIfAborted();
    const bytes = this.snapshots.get(key);
    if (bytes === undefined || bytes.length > maxBytes) throw new Error('Invalid test read');
    return bytes.slice();
  };

  override async put(key: string, body: Uint8Array, contentType: string, signal?: AbortSignal) {
    await super.put(key, body, contentType, signal);
    this.snapshots.set(key, body.slice());
  }

  override async delete(key: string) {
    await super.delete(key);
    this.snapshots.delete(key);
  }
}
