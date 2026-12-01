import { randomUUID } from 'node:crypto';
import {
  assertUploadAllowed,
  DEFAULT_DOWNLOAD_TTL_SECONDS,
  UploadRejectedError,
  type BlobStore,
} from '../blob.js';

interface PendingUpload {
  key: string;
  contentType: string;
  length: number;
}

/** In-memory `BlobStore` for unit tests and fakes. */
export class MemoryBlobStore implements BlobStore {
  private readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();
  private readonly uploads = new Map<string, PendingUpload>();

  presignUpload(a: {
    key: string;
    contentType: string;
    maxBytes: number;
  }): Promise<{ url: string; headers: Record<string, string> }> {
    try {
      assertUploadAllowed(a);
    } catch (error) {
      return Promise.reject(error);
    }
    const token = randomUUID();
    this.uploads.set(token, { key: a.key, contentType: a.contentType, length: a.maxBytes });
    return Promise.resolve({
      url: `memory://blob/${a.key}?upload=${token}`,
      headers: { 'Content-Type': a.contentType, 'Content-Length': String(a.maxBytes) },
    });
  }

  presignDownload(key: string, ttlSeconds = DEFAULT_DOWNLOAD_TTL_SECONDS): Promise<string> {
    return Promise.resolve(`memory://blob/${key}?download=${randomUUID()}&ttl=${ttlSeconds}`);
  }

  get(key: string): Promise<Uint8Array> {
    const found = this.objects.get(key);
    if (found === undefined) return Promise.reject(new Error(`blob not found: ${key}`));
    return Promise.resolve(found.body.slice());
  }

  put(key: string, body: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.objects.set(key, { body: body.slice(), contentType });
    return Promise.resolve();
  }

  head(key: string): Promise<{ sizeBytes: number; contentType: string } | undefined> {
    const found = this.objects.get(key);
    return Promise.resolve(
      found === undefined
        ? undefined
        : { sizeBytes: found.body.byteLength, contentType: found.contentType },
    );
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }

  /**
   * Stand-in for the client's HTTP PUT to a presigned URL. Applies the same
   * check S3 does: content type and length must match what was signed.
   */
  simulateUpload(url: string, headers: Record<string, string>, body: Uint8Array): Promise<void> {
    const token = new URL(url).searchParams.get('upload');
    const pending = token === null ? undefined : this.uploads.get(token);
    if (token === null || pending === undefined) {
      return Promise.reject(new Error('unknown or expired upload URL'));
    }
    if (headers['Content-Type'] !== pending.contentType) {
      return Promise.reject(new UploadRejectedError('content_type', 'Content-Type does not match'));
    }
    if (body.byteLength !== pending.length) {
      return Promise.reject(new UploadRejectedError('size', 'Content-Length does not match'));
    }
    this.uploads.delete(token);
    return this.put(pending.key, body, pending.contentType);
  }

  contentTypeOf(key: string): string | undefined {
    return this.objects.get(key)?.contentType;
  }
}
