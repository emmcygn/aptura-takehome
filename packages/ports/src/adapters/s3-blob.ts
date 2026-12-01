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
  DEFAULT_DOWNLOAD_TTL_SECONDS,
  UPLOAD_TTL_SECONDS,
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

  async get(key: string): Promise<Uint8Array> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(IO_TIMEOUT_MS),
    });
    if (out.Body === undefined) throw new Error(`blob has no body: ${key}`);
    return out.Body.transformToByteArray();
  }

  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = AbortSignal.timeout(IO_TIMEOUT_MS);
    const abortSignal = signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
    abortSignal.throwIfAborted();
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
      { abortSignal },
    );
  }

  async head(key: string): Promise<{ sizeBytes: number; contentType: string } | undefined> {
    const abortSignal = AbortSignal.timeout(IO_TIMEOUT_MS);
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal,
      });
      return { sizeBytes: out.ContentLength ?? 0, contentType: out.ContentType ?? '' };
    } catch (error) {
      const status =
        error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
      if (status === 404) return undefined;
      if (status === 403) {
        // For a general-purpose bucket, the exact key sorts first among all
        // keys with this prefix. An absent key or current delete marker is
        // missing; a denied listing leaves the original 403 ambiguous.
        const listing = await this.client
          .send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 1 }), {
            abortSignal,
          })
          .catch(() => undefined);
        if (
          listing !== undefined &&
          !listing.IsTruncated &&
          !listing.Contents?.some(({ Key }) => Key === key)
        )
          return undefined;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(IO_TIMEOUT_MS),
    });
  }
}
