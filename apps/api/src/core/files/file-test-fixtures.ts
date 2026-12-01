import { MemoryBlobStore, type BlobReadOptions } from '@aptura/ports';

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

/** Require both controls on every byte read made through an upload fixture. */
export class BoundedTestBlob extends MemoryBlobStore {
  override get(key: string, options?: BlobReadOptions): Promise<Uint8Array> {
    if (options?.maxBytes === undefined || options.signal === undefined) {
      throw new Error('Test blob requires a bounded and abortable read');
    }
    return super.get(key, options);
  }
}
