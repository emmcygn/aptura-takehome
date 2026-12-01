import { getEventListeners, once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { arrayBuffer } from 'node:stream/consumers';
import { ListObjectsV2Command, S3ServiceException, type S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { awsTestEnv, testEnv } from '../test-env.js';
import { S3BlobStore } from './s3-blob.js';

describe('S3BlobStore reads with a controlled client', () => {
  const key = 'cv/private-object.pdf';

  function controlledRead() {
    const blob = new S3BlobStore(testEnv());
    const client = (blob as unknown as { client: S3Client }).client;
    return { blob, send: vi.spyOn(client, 'send') };
  }

  it('distinguishes a rejected S3 PUT from an ambiguous timeout even when both return 400', async () => {
    const { blob, send } = controlledRead();
    const badDigest = new S3ServiceException({
      name: 'BadDigest',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });
    const timeout = new S3ServiceException({
      name: 'RequestTimeout',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
    });
    send.mockRejectedValueOnce(badDigest).mockRejectedValueOnce(timeout);
    await expect(blob.put(key, new Uint8Array([1]), 'application/pdf')).rejects.toMatchObject({
      name: 'BlobPutRejectedError',
    });
    await expect(blob.put(key, new Uint8Array([1]), 'application/pdf')).rejects.toBe(timeout);
  });

  function s3Body(stream: Readable) {
    return Object.assign(stream, {
      async transformToByteArray() {
        return new Uint8Array(await arrayBuffer(stream));
      },
    });
  }

  it.each([undefined, 1, 10_000])('uses actual bytes with declared length %s', async (length) => {
    const { blob, send } = controlledRead();
    const body = Uint8Array.from({ length: 4_096 }, (_, i) => i);
    send.mockImplementationOnce(async () => ({
      Body: s3Body(Readable.from(Array.from(body, (byte) => new Uint8Array([byte])))),
      ContentLength: length,
    }));
    await expect(blob.get(key, { maxBytes: body.length })).resolves.toEqual(body);
  });

  it.each([
    [1, undefined],
    [1, 0],
    [128 * 1024, 1],
  ] as const)(
    'destroys the body on overflow from a %s-byte chunk with declared length %s',
    async (chunkSize, length) => {
      const { blob, send } = controlledRead();
      const stream = new PassThrough();
      send.mockImplementationOnce(async () => ({ Body: s3Body(stream), ContentLength: length }));
      const closed = once(stream, 'close');
      const download = blob.get(key, { maxBytes: 2 });
      const rejected = expect(download).rejects.toMatchObject({
        name: 'BlobTooLargeError',
        message: 'Blob exceeds the read limit.',
      });
      stream.write(Buffer.alloc(2));
      stream.write(Buffer.alloc(chunkSize));

      try {
        await rejected;
        expect(stream.destroyed).toBe(true);
        await closed;
        expect(stream.listenerCount('data')).toBe(0);
        expect(stream.listenerCount('error')).toBe(0);
      } finally {
        stream.destroy();
      }
    },
  );

  it('accepts an empty stream at a zero limit', async () => {
    const { blob, send } = controlledRead();
    send.mockImplementationOnce(async () => ({ Body: s3Body(Readable.from([])) }));
    await expect(blob.get(key, { maxBytes: 0 })).resolves.toEqual(new Uint8Array());
  });

  it('keeps missing objects, absent response bodies and stream failures separate', async () => {
    const { blob, send } = controlledRead();
    const stream = new Readable({
      read() {
        this.destroy(new Error('private stream details'));
      },
    });
    send
      .mockRejectedValueOnce(
        new S3ServiceException({
          name: 'NoSuchKey',
          $fault: 'client',
          $metadata: { httpStatusCode: 404 },
        }),
      )
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => ({ Body: s3Body(stream) }))
      .mockRejectedValueOnce(new Error('private provider details'));
    await expect(blob.get(key)).rejects.toMatchObject({
      name: 'BlobNotFoundError',
      message: 'Blob not found.',
    });
    for (let i = 0; i < 3; i++) {
      await expect(blob.get(key)).rejects.toMatchObject({
        name: 'BlobReadError',
        message: 'Blob read failed.',
      });
    }
    expect(stream.destroyed).toBe(true);
    expect(stream.listenerCount('error')).toBe(0);
  });

  it('distinguishes an absent key from a denied read when S3 responds with 403', async () => {
    const { blob, send } = controlledRead();
    const forbidden = new S3ServiceException({
      name: 'AccessDenied',
      $fault: 'client',
      $metadata: { httpStatusCode: 403 },
    });
    send
      .mockRejectedValueOnce(forbidden)
      .mockImplementationOnce(async () => ({
        IsTruncated: true,
        Contents: [{ Key: key + '-first' }],
      }))
      .mockRejectedValueOnce(forbidden)
      .mockImplementationOnce(async () => ({ Contents: [{ Key: key }] }))
      .mockRejectedValueOnce(forbidden)
      .mockRejectedValueOnce(forbidden);
    await expect(blob.get(key)).rejects.toMatchObject({ name: 'BlobNotFoundError' });
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(ListObjectsV2Command);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ input: { Prefix: key, MaxKeys: 1 } });
    await expect(blob.get(key)).rejects.toMatchObject({ name: 'BlobReadError' });
    await expect(blob.get(key)).rejects.toMatchObject({ name: 'BlobReadError' });
  });

  it.each([
    [{ IsTruncated: false }, 'BlobNotFoundError'],
    [{ IsTruncated: true, Contents: [] }, 'BlobReadError'],
    [{ Contents: [] }, 'BlobReadError'],
    [{ IsTruncated: true, Contents: [{}] }, 'BlobReadError'],
    [{ IsTruncated: false, Contents: [{ Key: 'different/prefix' }] }, 'BlobReadError'],
    [{ IsTruncated: true, Contents: [{ Key: key }] }, 'BlobReadError'],
  ])('classifies a masked 403 using the first list page (%j)', async (listing, name) => {
    const { blob, send } = controlledRead();
    send
      .mockRejectedValueOnce(
        new S3ServiceException({
          name: 'AccessDenied',
          $fault: 'client',
          $metadata: { httpStatusCode: 403 },
        }),
      )
      .mockImplementationOnce(async () => listing);
    await expect(blob.get(key)).rejects.toMatchObject({ name });
  });

  it('does not send a request for a pre-aborted read', async () => {
    const { blob, send } = controlledRead();
    send.mockImplementationOnce(async () => ({ Body: s3Body(Readable.from([])) }));
    await expect(blob.get(key, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('does not send a request for an invalid read limit', async () => {
    const { blob, send } = controlledRead();
    send.mockImplementationOnce(async () => ({ Body: s3Body(Readable.from([])) }));
    await expect(blob.get(key, { maxBytes: -1 })).rejects.toThrow(RangeError);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects cancellation before the response and destroys a late body', async () => {
    const { blob, send } = controlledRead();
    const stream = new PassThrough();
    let respond!: (response: { Body: Readable }) => void;
    const response = new Promise<{ Body: Readable }>((resolve) => {
      respond = resolve;
    });
    send.mockImplementationOnce(() => response);
    const controller = new AbortController();
    const closed = once(stream, 'close');
    const download = blob.get(key, { signal: controller.signal });
    const rejected = expect(download).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Blob read aborted.',
    });
    controller.abort(new Error('private cancellation reason'));
    try {
      expect(send.mock.calls[0]?.[1]).toMatchObject({ abortSignal: { aborted: true } });
      await rejected;
      expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
    } finally {
      // Settle the controlled request even if the assertions fail.
      void rejected.catch(() => undefined);
      respond({ Body: s3Body(stream) });
    }
    await closed;
    expect(stream.destroyed).toBe(true);
  });

  it.each(['during the body', 'at end of stream'])(
    'cleans up after cancellation %s',
    async (when) => {
      const { blob, send } = controlledRead();
      const controller = new AbortController();
      const stream = new PassThrough();
      const closed = once(stream, 'close');
      send.mockImplementationOnce(async () => ({ Body: s3Body(stream) }));
      const download = blob.get(key, { maxBytes: 2, signal: controller.signal });
      const rejected = expect(download).rejects.toMatchObject({ name: 'AbortError' });
      // Give the adapter a turn to attach its body reader before emitting bytes.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (when === 'during the body') {
        stream.once('data', () => controller.abort());
        stream.write(Buffer.alloc(2));
      } else {
        stream.once('end', () => controller.abort());
        stream.end(Buffer.alloc(2));
      }

      await rejected;
      await closed;
      expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
      expect(stream.listenerCount('data')).toBe(0);
      expect(stream.listenerCount('error')).toBe(0);
    },
  );

  it('removes the cancellation listener after success', async () => {
    const { blob, send } = controlledRead();
    const controller = new AbortController();
    send.mockImplementationOnce(async () => ({
      Body: s3Body(Readable.from([new Uint8Array([1])])),
    }));
    await expect(blob.get(key, { signal: controller.signal })).resolves.toEqual(
      new Uint8Array([1]),
    );
    expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
  });

  it('times out a stalled response body and closes it', async () => {
    vi.useFakeTimers();
    const { blob, send } = controlledRead();
    const stream = new PassThrough();
    send.mockImplementationOnce(async () => ({ Body: s3Body(stream) }));
    try {
      const result = vi.fn();
      void blob.get(key).then(result, result);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(result).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'BlobReadError', message: 'Blob read failed.' }),
      );
      expect(stream.destroyed).toBe(true);
    } finally {
      stream.destroy();
      vi.useRealTimers();
    }
  });
});

describe('S3BlobStore presigned URLs', () => {
  it('upload URL has no checksum params and signs exactly host, content-type, content-length', async () => {
    const blob = new S3BlobStore(testEnv());
    const { url } = await blob.presignUpload({
      key: 'staging/cv/test-presign-shape/a.pdf',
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
