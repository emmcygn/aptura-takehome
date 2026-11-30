import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { UPLOAD_LIMITS, UploadRejectedError, type BlobStore } from './blob.js';
import { MemoryBlobStore } from './adapters/memory-blob.js';
import { S3BlobStore } from './adapters/s3-blob.js';
import { testEnv } from './test-env.js';

interface Harness {
  blob: BlobStore;
  /** What the client does with a presigned upload; returns true if accepted. */
  upload(
    presigned: { url: string; headers: Record<string, string> },
    body: Uint8Array,
    headerOverrides?: Record<string, string>,
  ): Promise<boolean>;
  download(url: string): Promise<Uint8Array>;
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

function s3Harness(): Harness {
  const blob = new S3BlobStore(testEnv());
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

const harnesses: [string, () => Harness][] = [
  ['memory', memoryHarness],
  ['s3 (MinIO)', s3Harness],
];

const PDF = 'application/pdf';

describe.each(harnesses)('BlobStore contract: %s', (_name, make) => {
  const run = `cv/test-${randomUUID()}`;

  it('round-trips put and get', async () => {
    const { blob } = make();
    const body = new Uint8Array([1, 2, 3, 250]);
    await blob.put(`${run}/roundtrip.pdf`, body, PDF);
    expect(Array.from(await blob.get(`${run}/roundtrip.pdf`))).toEqual([1, 2, 3, 250]);
  });

  it('rejects get for a missing key', async () => {
    const { blob } = make();
    await expect(blob.get(`${run}/missing.pdf`)).rejects.toThrow();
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
    it('rejects more than 10 MB for cv/ keys', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'cv/a.pdf',
          contentType: PDF,
          maxBytes: UPLOAD_LIMITS['cv/'].maxBytes + 1,
        }),
      ).rejects.toMatchObject({ name: 'UploadRejectedError', reason: 'size' });
    });

    it('accepts exactly 10 MB for cv/ keys', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({ key: 'cv/a.pdf', contentType: PDF, maxBytes: 10 * 1024 * 1024 }),
      ).resolves.toHaveProperty('url');
    });

    it('rejects content types that are not allowed for the prefix', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'cv/a.exe',
          contentType: 'application/x-msdownload',
          maxBytes: 10,
        }),
      ).rejects.toMatchObject({ reason: 'content_type' });
      await expect(
        blob.presignUpload({ key: 'document/a.txt', contentType: 'text/plain', maxBytes: 10 }),
      ).rejects.toMatchObject({ reason: 'content_type' });
      await expect(
        blob.presignUpload({ key: 'video/a.mov', contentType: 'video/quicktime', maxBytes: 10 }),
      ).rejects.toMatchObject({ reason: 'content_type' });
    });

    it('allows video up to 500 MB and no more', async () => {
      const { blob } = make();
      await expect(
        blob.presignUpload({
          key: 'video/a.webm',
          contentType: 'video/webm',
          maxBytes: 500 * 1024 * 1024,
        }),
      ).resolves.toHaveProperty('url');
      await expect(
        blob.presignUpload({
          key: 'video/a.webm',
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
        blob.presignUpload({ key: 'cv/../secret.pdf', contentType: PDF, maxBytes: 10 }),
      ).rejects.toMatchObject({ reason: 'bad_key' });
      await expect(
        blob.presignUpload({ key: 'cv/a.pdf', contentType: PDF, maxBytes: 0 }),
      ).rejects.toMatchObject({ reason: 'size' });
    });
  });
});
