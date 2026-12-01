import { addAbortListener } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Env } from '@aptura/config';
import {
  assertUploadAllowed,
  BlobNotFoundError,
  BlobPutRejectedError,
  BlobReadAbortedError,
  BlobReadError,
  BlobTooLargeError,
  DEFAULT_DOWNLOAD_TTL_SECONDS,
  getBlobReadLimit,
  UPLOAD_TTL_SECONDS,
  type BlobReadOptions,
  type BlobStore,
} from '../blob.js';

const IO_TIMEOUT_MS = 5_000;
const MAX_PENDING_SIGNERS = 16;

type S3Env = Pick<
  Env,
  'S3_ENDPOINT' | 'S3_REGION' | 'S3_BUCKET' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY'
>;

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  private pendingSigners = 0;

  constructor(env: S3Env) {
    this.bucket = env.S3_BUCKET;
    this.client = new S3Client({
      region: env.S3_REGION,
      // A successful fake signing PUT should settle its only request.
      maxAttempts: 1,
      requestHandler: {
        connectionTimeout: 1500,
        requestTimeout: IO_TIMEOUT_MS,
        throwOnRequestTimeout: true,
      },
      // The SDK default adds an empty-body CRC32 to presigned PUTs (and a
      // checksum-mode flag to GETs). Real S3 rejects the PUT because the
      // checksum does not match the bytes the client uploads; MinIO ignores it.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(env.S3_ENDPOINT !== undefined ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
      ...(env.S3_ACCESS_KEY_ID !== undefined && env.S3_SECRET_ACCESS_KEY !== undefined
        ? {
            credentials: {
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
            },
          }
        : {}),
    });
  }

  async presignUpload(a: {
    key: string;
    contentType: string;
    maxBytes: number;
  }): Promise<{ url: string; headers: Record<string, string> }> {
    assertUploadAllowed(a);
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: a.key,
      ContentType: a.contentType,
      ContentLength: a.maxBytes,
    });
    const url = await this.sign(command, {
      expiresIn: UPLOAD_TTL_SECONDS,
      // Without this the signer leaves both headers out of the signature.
      signableHeaders: new Set(['content-type', 'content-length']),
    });
    return {
      url,
      headers: { 'Content-Type': a.contentType, 'Content-Length': String(a.maxBytes) },
    };
  }

  presignDownload(key: string, ttlSeconds = DEFAULT_DOWNLOAD_TTL_SECONDS): Promise<string> {
    return this.sign(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: ttlSeconds,
    });
  }

  private async sign(
    command: GetObjectCommand | PutObjectCommand,
    options: Parameters<typeof getSignedUrl>[2],
  ): Promise<string> {
    if (this.pendingSigners >= MAX_PENDING_SIGNERS) throw new Error('Storage signing is busy.');
    this.pendingSigners++;
    // AWS signing may wait for credentials and offers no abort signal. Retain
    // its slot until it settles, even after returning a timeout to the caller.
    const signed = getSignedUrl(this.client, command, options).finally(() => {
      this.pendingSigners--;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        signed,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Storage signing timed out.')), IO_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async get(key: string, options?: BlobReadOptions): Promise<Uint8Array> {
    const maxBytes = getBlobReadLimit(options);
    const controller = new AbortController();
    const { signal } = controller;
    let rejectInterruption!: (error: Error) => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectInterruption = reject;
    });
    let interruption: Error | undefined;
    let body: Readable | undefined;

    function stop(error: Error): void {
      if (interruption !== undefined) return;
      interruption = error;
      body?.destroy();
      controller.abort();
      rejectInterruption(error);
    }

    const callerSignal = options?.signal;
    const subscription =
      callerSignal &&
      addAbortListener(callerSignal, () => {
        stop(new BlobReadAbortedError());
      });
    const timer = setTimeout(() => stop(new BlobReadError()), IO_TIMEOUT_MS);
    timer.unref();

    const download = async (): Promise<Uint8Array> => {
      const out = await this.client
        .send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal })
        .catch(async (error: unknown) => {
          if (!signal.aborted && error instanceof S3ServiceException) {
            const status = error.$metadata.httpStatusCode;
            if (
              error.name === 'NoSuchKey' ||
              (status === 404 && error.name !== 'NoSuchBucket') ||
              (status === 403 && (await this.isMissingKey(key, signal)))
            ) {
              throw new BlobNotFoundError();
            }
          }
          throw error;
        });
      // The Node S3 client supplies an IncomingMessage (a Readable).
      const stream = out.Body;
      if (!(stream instanceof Readable)) throw new BlobReadError();
      body = stream;
      // A response can arrive after the caller has already received cancellation.
      if (interruption !== undefined) {
        stream.destroy();
        throw interruption;
      }

      const chunks: Uint8Array[] = [];
      let size = 0;
      const collect = (chunk: unknown): void => {
        if (interruption !== undefined) return;
        if (!(chunk instanceof Uint8Array)) {
          stop(new BlobReadError());
        } else if (chunk.byteLength > maxBytes - size) {
          stop(new BlobTooLargeError());
        } else if (chunk.byteLength > 0) {
          chunks.push(chunk);
          size += chunk.byteLength;
        }
      };
      const completion = finished(stream, { cleanup: true, writable: false });
      stream.on('data', collect);
      try {
        await completion;
        if (interruption !== undefined) throw interruption;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      } finally {
        stream.off('data', collect);
        stream.destroy();
      }
    };

    try {
      const bytes = await Promise.race([download(), interrupted]);
      if (interruption !== undefined) throw interruption;
      return bytes;
    } catch (error) {
      if (interruption !== undefined) throw interruption;
      if (error instanceof BlobNotFoundError) throw error;
      throw new BlobReadError();
    } finally {
      clearTimeout(timer);
      subscription?.[Symbol.dispose]();
    }
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = AbortSignal.timeout(IO_TIMEOUT_MS);
    const abortSignal = signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
    if (abortSignal.aborted) throw new BlobPutRejectedError();
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
        { abortSignal },
      );
    } catch (error) {
      // maxAttempts is one. A definite client rejection leaves no earlier PUT pending.
      if (
        error instanceof S3ServiceException &&
        (['BadDigest', 'InvalidDigest', 'InvalidArgument', 'InvalidRequest'].includes(error.name) ||
          [401, 403, 404, 411, 412, 413, 415].includes(error.$metadata.httpStatusCode ?? 0))
      ) {
        throw new BlobPutRejectedError();
      }
      throw error;
    }
  }

  async head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; contentType: string } | undefined> {
    const timeout = AbortSignal.timeout(IO_TIMEOUT_MS);
    const abortSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    abortSignal.throwIfAborted();
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal,
      });
      return { sizeBytes: out.ContentLength ?? 0, contentType: out.ContentType ?? '' };
    } catch (error) {
      const status =
        error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
      if (status === 404) return undefined;
      if (status === 403 && (await this.isMissingKey(key, abortSignal))) return undefined;
      throw error;
    }
  }

  private async isMissingKey(key: string, abortSignal: AbortSignal): Promise<boolean> {
    // The exact key sorts first in a general-purpose bucket. If the list is
    // denied, the original 403 remains ambiguous.
    const listing = await this.client
      .send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 1 }), {
        abortSignal,
      })
      .catch(() => undefined);
    if (listing === undefined) return false;
    const first = listing.Contents?.[0];
    if (first !== undefined) {
      return typeof first.Key === 'string' && first.Key.startsWith(key) && first.Key !== key;
    }
    return (
      listing.IsTruncated === false &&
      (listing.KeyCount ?? 0) === 0 &&
      (listing.CommonPrefixes?.length ?? 0) === 0
    );
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(IO_TIMEOUT_MS);
    const abortSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    abortSignal.throwIfAborted();
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal,
    });
  }
}
