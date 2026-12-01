import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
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

type S3Env = Pick<
  Env,
  'S3_ENDPOINT' | 'S3_REGION' | 'S3_BUCKET' | 'S3_ACCESS_KEY_ID' | 'S3_SECRET_ACCESS_KEY'
>;

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(env: S3Env) {
    this.bucket = env.S3_BUCKET;
    this.client = new S3Client({
      region: env.S3_REGION,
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
    const url = await getSignedUrl(this.client, command, {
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
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: ttlSeconds,
    });
  }

  async get(key: string): Promise<Uint8Array> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (out.Body === undefined) throw new Error(`blob has no body: ${key}`);
    return out.Body.transformToByteArray();
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async head(key: string): Promise<{ sizeBytes: number; contentType: string } | undefined> {
    try {
      const out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { sizeBytes: out.ContentLength ?? 0, contentType: out.ContentType ?? '' };
    } catch (error) {
      // S3 answers 403, not 404, for a missing object when the caller may not
      // list the bucket, and the API's role may not. A real permission problem
      // therefore also reads as "missing"; `put` and `get` still report it.
      const status =
        error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
      if (status === 404 || status === 403) return undefined;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
