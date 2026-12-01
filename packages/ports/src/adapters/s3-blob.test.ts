import { ListObjectsV2Command, S3ServiceException, type S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { awsTestEnv, testEnv } from '../test-env.js';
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

describe('S3BlobStore client config', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('without endpoint or keys uses the default credential chain and virtual-hosted URLs', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAFROMCHAIN');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-from-chain');
    const env = awsTestEnv({ S3_BUCKET: 'my-bucket', S3_REGION: 'eu-west-2' });
    expect(env.S3_ENDPOINT).toBeUndefined();
    expect(env.S3_ACCESS_KEY_ID).toBeUndefined();
    const blob = new S3BlobStore(env);
    const client = (blob as unknown as { client: S3Client }).client;
    expect((await client.config.credentials()).accessKeyId).toBe('AKIAFROMCHAIN');
    expect(client.config.forcePathStyle).toBeFalsy();
    const url = new URL(await blob.presignDownload('cv/x.pdf'));
    expect(url.hostname).toBe('my-bucket.s3.eu-west-2.amazonaws.com');
  });

  it('with an endpoint (MinIO) forces path-style addressing', async () => {
    const blob = new S3BlobStore(testEnv());
    const url = new URL(await blob.presignDownload('cv/x.pdf'));
    expect(url.hostname).toBe('localhost');
    expect(url.pathname.startsWith('/aptura-local/')).toBe(true);
  });
});

it('distinguishes a forbidden head from an absent object using the exact key prefix', async () => {
  const blob = new S3BlobStore(testEnv());
  const client = (blob as unknown as { client: S3Client }).client;
  const denied = new S3ServiceException({
    name: 'Forbidden',
    $fault: 'client',
    $metadata: { httpStatusCode: 403 },
  });
  const key = 'cv/test/document';
  const send = vi.spyOn(client, 'send');
  send
    .mockRejectedValueOnce(denied)
    .mockImplementationOnce(async () => ({ Contents: [{ Key: key }] }));
  await expect(blob.head(key)).rejects.toBe(denied);
  expect(send.mock.calls[1]?.[0]).toBeInstanceOf(ListObjectsV2Command);
  expect(send.mock.calls[1]?.[0]).toMatchObject({ input: { Prefix: key, MaxKeys: 1 } });

  send
    .mockRejectedValueOnce(denied)
    .mockImplementationOnce(async () => ({ Contents: [{ Key: key + '-other' }] }));
  await expect(blob.head(key)).resolves.toBeUndefined();
  send.mockRejectedValueOnce(denied).mockRejectedValueOnce(new Error('cannot list'));
  await expect(blob.head(key)).rejects.toBe(denied);
});

it('bounds calls that are stalled waiting for signing credentials', async () => {
  const blob = new S3BlobStore(testEnv());
  const client = (blob as unknown as { client: S3Client }).client;
  let release: () => void = () => undefined;
  const credentials = new Promise<{ accessKeyId: string; secretAccessKey: string }>((resolve) => {
    release = () => resolve({ accessKeyId: 'test', secretAccessKey: 'test' });
  });
  vi.spyOn(client.config, 'credentials').mockReturnValue(credentials);
  vi.useFakeTimers();
  try {
    const waiting = blob.presignDownload('cv/test.pdf');
    const status = vi.fn();
    void waiting.then(status, status);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Storage signing timed out.' }),
    );
  } finally {
    release();
    vi.useRealTimers();
  }
});
