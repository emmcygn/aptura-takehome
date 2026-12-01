import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { afterAll, describe, expect, it } from 'vitest';
import { BlobTooLargeError, UPLOAD_LIMITS, UploadRejectedError, type BlobStore } from './blob.js';
import { MemoryBlobStore } from './adapters/memory-blob.js';
import { S3BlobStore } from './adapters/s3-blob.js';
import { AWS_TARGET, awsTestEnv, testEnv } from './test-env.js';

interface Harness {
  blob: BlobStore;
  /** What the client does with a presigned upload; returns true if accepted. */
  upload(
    presigned: { url: string; headers: Record<string, string> },
    body: Uint8Array,
    headerOverrides?: Record<string, string>,
  ): Promise<boolean>;
  download(url: string): Promise<Uint8Array>;
  /** Deletes every object under `prefix`. Only real AWS needs it. */
  cleanup?(prefix: string): Promise<void>;
}

function memoryHarness(): Harness {
  const blob = new MemoryBlobStore();
  return {
    blob,
    async upload(presigned, body, headerOverrides = {}) {
      try {
        await blob.simulateUpload(
          presigned.url,
          { ...presigned.headers, ...headerOverrides },
          body,
        );
        return true;
      } catch {
        return false;
      }
    },
    async download(url) {
      const key = new URL(url).pathname.replace(/^\//, '');
      return blob.get(key);
    },
  };
}

function s3Harness(env = testEnv()): Harness {
  const blob = new S3BlobStore(env);
  return {
    blob,
    async upload(presigned, body, headerOverrides = {}) {
      const headers = { ...presigned.headers, ...headerOverrides };
      // fetch computes Content-Length from the body itself.
      delete headers['Content-Length'];
      const res = await fetch(presigned.url, { method: 'PUT', headers, body });
      return res.ok;
    },
    async download(url) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`download failed: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}

/** Real S3 via the default credential chain; deletes what it wrote. */
function awsHarness(): Harness {
  const env = awsTestEnv();
  const client = new S3Client({ region: env.S3_REGION });
  return {
    ...s3Harness(env),
    async cleanup(prefix) {
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: env.S3_BUCKET,
            Prefix: `${prefix}/`,
            ...(token !== undefined ? { ContinuationToken: token } : {}),
          }),
        );
        for (const o of page.Contents ?? []) {
          await client.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: o.Key }));
        }
        token = page.NextContinuationToken;
      } while (token !== undefined);
    },
  };
}

// `pnpm test:aws` runs the same suite against real S3 and nothing else.
const harnesses: [string, () => Harness][] = AWS_TARGET
  ? [['s3 (real AWS)', awsHarness]]
  : [
      ['memory', memoryHarness],
      ['s3 (MinIO)', s3Harness],
    ];

const PDF = 'application/pdf';

describe.each(harnesses)('BlobStore contract: %s', (_name, make) => {
  const run = `staging/cv/test-${randomUUID()}`;
  afterAll(async () => {
    await make().cleanup?.(run);
  });

  it('round-trips put and get', async () => {
    const { blob } = make();
    const body = new Uint8Array([1, 2, 3, 250]);
    await blob.put(`${run}/roundtrip.pdf`, body, PDF);
    expect(Array.from(await blob.get(`${run}/roundtrip.pdf`))).toEqual([1, 2, 3, 250]);
  });

  it('rejects get for a missing key', async () => {
    const { blob } = make();
    await expect(blob.get(`${run}/missing.pdf`, { maxBytes: 0 })).rejects.toMatchObject({
      name: 'BlobNotFoundError',
      message: 'Blob not found.',
    });
  });

  it('allows exactly the requested read limit, including zero for an empty blob', async () => {
    const { blob } = make();
    const key = `${run}/limited.pdf`;
    const body = new Uint8Array([1, 2, 3]);
    await blob.put(key, body, PDF);
    await blob.put(`${run}/empty.pdf`, new Uint8Array(), PDF);

    await expect(blob.get(key, { maxBytes: 3 })).resolves.toEqual(body);
    await expect(blob.get(`${run}/empty.pdf`, { maxBytes: 0 })).resolves.toEqual(new Uint8Array());
    const overflow = blob.get(key, { maxBytes: 2 });
    await expect(overflow).rejects.toBeInstanceOf(BlobTooLargeError);
    await expect(overflow).rejects.toMatchObject({
      name: 'BlobTooLargeError',
      message: 'Blob exceeds the read limit.',
    });
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid read limit %s before looking for the key',
    async (maxBytes) => {
      const { blob } = make();
      await expect(blob.get(`${run}/missing.pdf`, { maxBytes })).rejects.toThrow(RangeError);
    },
  );

  it('rejects a pre-aborted read without exposing the abort reason', async () => {
    const { blob } = make();
    const signal = AbortSignal.abort(new Error('private cancellation reason'));
    await expect(blob.get(`${run}/missing.pdf`, { signal })).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Blob read aborted.',
    });
  });

  it('head reports size and type without the body, and undefined for a missing key', async () => {
    const { blob } = make();
    await blob.put(`${run}/head.pdf`, new Uint8Array(1234), PDF);

    expect(await blob.head(`${run}/head.pdf`)).toEqual({ sizeBytes: 1234, contentType: PDF });
    expect(await blob.head(`${run}/never-uploaded.pdf`)).toBeUndefined();
  });

  it('delete removes an object, and is a no-op for a missing one', async () => {
    const { blob } = make();
    await blob.put(`${run}/delete-me.pdf`, new Uint8Array(3), PDF);

    await blob.delete(`${run}/delete-me.pdf`);
    await blob.delete(`${run}/delete-me.pdf`);

    expect(await blob.head(`${run}/delete-me.pdf`)).toBeUndefined();
  });

  it('serves a presigned download for a stored object', async () => {
    const h = make();
    const body = new TextEncoder().encode('downloadable');
    await h.blob.put(`${run}/dl.pdf`, body, PDF);
    const url = await h.blob.presignDownload(`${run}/dl.pdf`, 60);
    expect(new TextDecoder().decode(await h.download(url))).toBe('downloadable');
  });

  it('accepts an upload that matches the presigned type and size', async () => {
    const h = make();
    const body = new TextEncoder().encode('hello cv');
    const presigned = await h.blob.presignUpload({
      key: `${run}/ok.pdf`,
      contentType: PDF,
      maxBytes: body.byteLength,
    });
    expect(presigned.headers['Content-Type']).toBe(PDF);
    expect(await h.upload(presigned, body)).toBe(true);
    expect(new TextDecoder().decode(await h.blob.get(`${run}/ok.pdf`))).toBe('hello cv');
  });

  it('refuses an upload with a different content type than the one signed', async () => {
    const h = make();
    const body = new TextEncoder().encode('sneaky');
    const presigned = await h.blob.presignUpload({
      key: `${run}/wrongtype.pdf`,
      contentType: PDF,
      maxBytes: body.byteLength,
    });
    expect(await h.upload(presigned, body, { 'Content-Type': 'text/html' })).toBe(false);
  });

  it('refuses an upload whose size differs from the one signed', async () => {
    const h = make();
    const presigned = await h.blob.presignUpload({
      key: `${run}/wrongsize.pdf`,
      contentType: PDF,
      maxBytes: 4,
    });
    expect(await h.upload(presigned, new Uint8Array(40))).toBe(false);
  });

  describe('presignUpload limits', () => {
    it('will not presign a final key', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({ key: 'cv/final/a.pdf', contentType: PDF, maxBytes: 4 }),
      ).rejects.toMatchObject({ reason: 'unknown_prefix' });
    });

    it('rejects more than 10 MB for cv/ keys', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'staging/cv/a.pdf',
          contentType: PDF,
          maxBytes: UPLOAD_LIMITS['staging/cv/'].maxBytes + 1,
        }),
      ).rejects.toMatchObject({ name: 'UploadRejectedError', reason: 'size' });
    });

    it('accepts exactly 10 MB for cv/ keys', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'staging/cv/a.pdf',
          contentType: PDF,
          maxBytes: 10 * 1024 * 1024,
        }),
      ).resolves.toHaveProperty('url');
    });

    it('rejects content types that are not allowed for the prefix', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'staging/cv/a.exe',
          contentType: 'application/x-msdownload',
          maxBytes: 10,
        }),
      ).rejects.toMatchObject({ reason: 'content_type' });
      await expect(
        blob.presignUpload({
          key: 'staging/document/a.txt',
          contentType: 'text/plain',
          maxBytes: 10,
        }),
      ).rejects.toMatchObject({ reason: 'content_type' });
      await expect(
        blob.presignUpload({
          key: 'staging/video/a.mov',
          contentType: 'video/quicktime',
          maxBytes: 10,
        }),
      ).rejects.toMatchObject({ reason: 'content_type' });
    });

    it('allows video up to 500 MB and no more', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'staging/video/a.webm',
          contentType: 'video/webm',
          maxBytes: 500 * 1024 * 1024,
        }),
      ).resolves.toHaveProperty('url');
      await expect(
        blob.presignUpload({
          key: 'staging/video/a.webm',
          contentType: 'video/webm',
          maxBytes: 500 * 1024 * 1024 + 1,
        }),
      ).rejects.toBeInstanceOf(UploadRejectedError);
    });

    it('rejects unknown prefixes, traversal and non-positive sizes', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({ key: 'other/a.pdf', contentType: PDF, maxBytes: 10 }),
      ).rejects.toMatchObject({ reason: 'unknown_prefix' });
      await expect(
        blob.presignUpload({ key: 'staging/cv/../secret.pdf', contentType: PDF, maxBytes: 10 }),
      ).rejects.toMatchObject({ reason: 'bad_key' });
      await expect(
        blob.presignUpload({ key: 'staging/cv/a.pdf', contentType: PDF, maxBytes: 0 }),
      ).rejects.toMatchObject({ reason: 'size' });
    });
  });
});

// Behaviour MinIO does not reproduce: real S3 checks the signature and the
// signed headers. The presigned PUT checksum bug was found this way.
describe.runIf(AWS_TARGET)('BlobStore on real S3: presigned URL enforcement', () => {
  const h = awsHarness();
  const run = `staging/cv/test-${randomUUID()}`;
  afterAll(async () => {
    await h.cleanup?.(run);
  });

  async function put(
    presigned: { url: string; headers: Record<string, string> },
    body: Uint8Array,
    headerOverrides: Record<string, string> = {},
  ): Promise<Response> {
    const headers = { ...presigned.headers, ...headerOverrides };
    delete headers['Content-Length']; // fetch derives it from the body
    return fetch(presigned.url, { method: 'PUT', headers, body });
  }

  it('accepts a PUT sent with the returned headers', async () => {
    const body = new TextEncoder().encode('real s3 put');
    const presigned = await h.blob.presignUpload({
      key: `${run}/put.pdf`,
      contentType: PDF,
      maxBytes: body.byteLength,
    });
    const res = await put(presigned, body);
    expect(res.status).toBe(200);
  });

  it('rejects the same URL with a different Content-Type with 403', async () => {
    const body = new TextEncoder().encode('wrong type');
    const presigned = await h.blob.presignUpload({
      key: `${run}/type.pdf`,
      contentType: PDF,
      maxBytes: body.byteLength,
    });
    const res = await put(presigned, body, { 'Content-Type': 'text/html' });
    expect(res.status).toBe(403);
  });

  it('rejects a body of a different length', async () => {
    const presigned = await h.blob.presignUpload({
      key: `${run}/len.pdf`,
      contentType: PDF,
      maxBytes: 4,
    });
    const res = await put(presigned, new Uint8Array(40));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it('serves the stored bytes from the presigned GET', async () => {
    const body = new Uint8Array([9, 8, 7, 6, 5]);
    await h.blob.put(`${run}/get.pdf`, body, PDF);
    const url = await h.blob.presignDownload(`${run}/get.pdf`, 60);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([9, 8, 7, 6, 5]);
  });
});
