import { describe, expect, it } from 'vitest';
import { testEnv } from '../test-env.js';
import { S3BlobStore } from './s3-blob.js';

describe('S3BlobStore presigned URLs', () => {
  it('upload URL has no checksum params and signs exactly host, content-type, content-length', async () => {
    const blob = new S3BlobStore(testEnv());
    const { url } = await blob.presignUpload({
      key: 'cv/test-presign-shape/a.pdf',
      contentType: 'application/pdf',
      maxBytes: 1234,
    });
    const params = new URL(url).searchParams;
    const names = [...params.keys()].map((k) => k.toLowerCase());
    expect(names.filter((n) => n.startsWith('x-amz-checksum'))).toEqual([]);
    expect(names).not.toContain('x-amz-sdk-checksum-algorithm');
    expect(params.get('X-Amz-SignedHeaders')?.split(';').sort()).toEqual([
      'content-length',
      'content-type',
      'host',
    ]);
  });

  it('download URL has no checksum params either', async () => {
    const blob = new S3BlobStore(testEnv());
    const url = await blob.presignDownload('cv/x.pdf');
    const names = [...new URL(url).searchParams.keys()].map((k) => k.toLowerCase());
    expect(names.filter((n) => n.includes('checksum'))).toEqual([]);
  });
});
