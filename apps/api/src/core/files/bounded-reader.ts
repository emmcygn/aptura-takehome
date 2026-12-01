import type { BlobStore } from '@aptura/ports';

type BoundedUploadReader = (
  key: string,
  options: { maxBytes: number; signal: AbortSignal },
) => Promise<Uint8Array>;

const readers = new WeakMap<BlobStore, BoundedUploadReader>();

/** Bind only an adapter that enforces the limit during the read. */
export function connectBoundedUploadReader(blob: BlobStore, reader: BoundedUploadReader): void {
  readers.set(blob, reader);
}

export const boundedUploadReader = (blob: BlobStore) => readers.get(blob);
