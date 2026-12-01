export interface BlobReadOptions {
  /** Inclusive limit on the actual bytes read. Must be a non-negative safe integer. */
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface BlobStore {
  /**
   * Returns a presigned PUT. The URL signs `Content-Type` and `Content-Length`,
   * so the client MUST send the returned `headers` and a body of exactly
   * `maxBytes` bytes: S3 rejects anything else (a PUT signature binds an exact
   * length, not a range). Callers pass the size the client declared.
   */
  presignUpload(a: {
    key: string;
    contentType: string;
    maxBytes: number;
  }): Promise<{ url: string; headers: Record<string, string> }>;
  presignDownload(key: string, ttlSeconds?: number): Promise<string>;
  get(key: string, options?: BlobReadOptions): Promise<Uint8Array>;
  put(key: string, body: Uint8Array, contentType: string, signal?: AbortSignal): Promise<void>;
  /** Size and declared media type, without checking bytes. Undefined when missing. */
  head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; contentType: string } | undefined>;
  /** Deletes the current key. On versioned storage, retained versions require a separate purge. */
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

/** The storage adapter can guarantee that this PUT will not publish bytes. */
export class BlobPutRejectedError extends Error {
  constructor() {
    super('Blob write was rejected.');
    this.name = 'BlobPutRejectedError';
  }
}

export class BlobTooLargeError extends Error {
  constructor() {
    super('Blob exceeds the read limit.');
    this.name = 'BlobTooLargeError';
  }
}

export class BlobNotFoundError extends Error {
  constructor() {
    super('Blob not found.');
    this.name = 'BlobNotFoundError';
  }
}

export class BlobReadAbortedError extends Error {
  constructor() {
    super('Blob read aborted.');
    this.name = 'AbortError';
  }
}

export class BlobReadError extends Error {
  constructor() {
    super('Blob read failed.');
    this.name = 'BlobReadError';
  }
}

/** Validates the byte limit and rejects cancellation before opening the blob. */
export function getBlobReadLimit({ maxBytes, signal }: BlobReadOptions = {}): number {
  if (signal?.aborted) throw new BlobReadAbortedError();
  if (maxBytes === undefined) return Infinity;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Blob read limit must be a non-negative safe integer.');
  }
  return maxBytes;
}

const MB = 1024 * 1024;

export interface UploadLimit {
  readonly maxBytes: number;
  readonly contentTypes: readonly string[];
}

/** Per-purpose upload limits, chosen by the key prefix. Shown by the API. */
export const UPLOAD_LIMITS = {
  'staging/cv/': {
    maxBytes: 10 * MB,
    contentTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
    ],
  },
  'staging/document/': { maxBytes: 10 * MB, contentTypes: ['application/pdf'] },
  'staging/video/': { maxBytes: 500 * MB, contentTypes: ['video/webm', 'video/mp4'] },
} as const satisfies Record<string, UploadLimit>;

export type UploadPrefix = keyof typeof UPLOAD_LIMITS;

export class UploadRejectedError extends Error {
  constructor(
    readonly reason: 'bad_key' | 'unknown_prefix' | 'content_type' | 'size',
    message: string,
  ) {
    super(message);
    this.name = 'UploadRejectedError';
  }
}

/** Throws `UploadRejectedError` unless the key, type and size are allowed. */
export function assertUploadAllowed(a: {
  key: string;
  contentType: string;
  maxBytes: number;
}): UploadLimit {
  if (a.key.split('/').some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
    throw new UploadRejectedError('bad_key', 'Invalid upload key.');
  }
  const prefix = (Object.keys(UPLOAD_LIMITS) as UploadPrefix[]).find((p) => a.key.startsWith(p));
  if (prefix === undefined) {
    throw new UploadRejectedError(
      'unknown_prefix',
      `key "${a.key}" must start with one of: ${Object.keys(UPLOAD_LIMITS).join(', ')}`,
    );
  }
  const limit: UploadLimit = UPLOAD_LIMITS[prefix];
  if (!limit.contentTypes.includes(a.contentType)) {
    throw new UploadRejectedError(
      'content_type',
      `content type "${a.contentType}" is not allowed for ${prefix} (allowed: ${limit.contentTypes.join(', ')})`,
    );
  }
  if (!Number.isInteger(a.maxBytes) || a.maxBytes <= 0 || a.maxBytes > limit.maxBytes) {
    throw new UploadRejectedError(
      'size',
      `size ${a.maxBytes} is not allowed for ${prefix} (max ${limit.maxBytes} bytes)`,
    );
  }
  return limit;
}

export const DEFAULT_DOWNLOAD_TTL_SECONDS = 300;
export const UPLOAD_TTL_SECONDS = 900;
