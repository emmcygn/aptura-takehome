import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { FakeESign, htmlToText } from './fake-esign.js';
import { MemoryFakeStateStore } from './fake-state.js';
import { MemoryBlobStore } from './memory-blob.js';

function make(): { esign: FakeESign; blob: MemoryBlobStore } {
  const blob = new MemoryBlobStore();
  return {
    blob,
    esign: new FakeESign({
      env: { NODE_ENV: 'test' },
      expertAppUrl: 'http://localhost:5173/',
      blob,
    }),
  };
}

const envelope = {
  operationId: '11431ac3-be04-4e89-bb61-21124e46b3a5',
  contractId: 'contract-1',
  html: '<h1>Services Agreement</h1><p>The Expert agrees to &amp; accepts the terms.</p>',
  signer: { name: 'Ada Lovelace', email: 'ada@example.test' },
  returnUrl: 'http://localhost:5173/apply?step=contract',
};

describe('FakeESign', () => {
  it('creates an envelope whose signUrl points at the fake signing page', async () => {
    const { esign } = make();
    const { providerRef, signUrl } = await esign.createEnvelope(envelope);
    expect(signUrl).toBe(
      `http://localhost:5173/fake/sign/${providerRef}?return=${encodeURIComponent(envelope.returnUrl)}`,
    );
    expect(await esign.getStatus(providerRef)).toEqual({ status: 'sent' });
  });

  it('writes a real PDF under document/ when signed', async () => {
    const { esign, blob } = make();
    const { providerRef } = await esign.createEnvelope(envelope);
    await esign.resolve(providerRef, 'signed');
    const status = await esign.getStatus(providerRef);
    expect(status.status).toBe('signed');
    expect(status.signedPdfKey).toMatch(/^document\/contracts\/.+\.pdf$/);

    const bytes = await blob.get(status.signedPdfKey as string);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(blob.contentTypeOf(status.signedPdfKey as string)).toBe('application/pdf');
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it('paginates long contracts and tolerates non-Latin text', async () => {
    const { esign, blob } = make();
    const long = Array.from({ length: 120 }, (_, i) => `<p>Clause ${i}: 同意 the terms.</p>`).join(
      '',
    );
    const { providerRef } = await esign.createEnvelope({ ...envelope, html: long });
    await esign.resolve(providerRef, 'signed');
    const { signedPdfKey } = await esign.getStatus(providerRef);
    const parsed = await PDFDocument.load(await blob.get(signedPdfKey as string));
    expect(parsed.getPageCount()).toBeGreaterThan(1);
  });

  it('records a decline with no PDF', async () => {
    const { esign } = make();
    const { providerRef } = await esign.createEnvelope(envelope);
    await esign.resolve(providerRef, 'declined');
    expect(await esign.getStatus(providerRef)).toEqual({ status: 'declined' });
  });

  it('keeps the first outcome once final', async () => {
    const { esign } = make();
    const { providerRef } = await esign.createEnvelope(envelope);
    await esign.resolve(providerRef, 'declined');
    await esign.resolve(providerRef, 'signed');
    expect((await esign.getStatus(providerRef)).status).toBe('declined');
  });

  it('getEnvelope returns the envelope, or undefined when there is none', async () => {
    const { esign } = make();
    const { providerRef } = await esign.createEnvelope(envelope);

    expect(await esign.getEnvelope(providerRef)).toMatchObject({ contractId: 'contract-1' });
    expect(await esign.getEnvelope('nope')).toBeUndefined();
  });

  describe('when the signature cannot be recorded', () => {
    /** Records every PDF written, and calls `onPut` after each one. */
    class RecordingBlobStore extends MemoryBlobStore {
      readonly written: string[] = [];
      onPut: () => Promise<void> = () => Promise.resolve();

      override async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
        this.written.push(key);
        await super.put(key, body, contentType);
        await this.onPut();
      }
    }

    function makeRecording(store = new MemoryFakeStateStore()) {
      const blob = new RecordingBlobStore();
      const esign = new FakeESign({
        env: { NODE_ENV: 'test' },
        expertAppUrl: 'http://localhost:5173',
        blob,
        store,
      });
      return { blob, store, esign };
    }

    async function storedPdfs(blob: RecordingBlobStore): Promise<string[]> {
      const heads = await Promise.all(blob.written.map((key) => blob.head(key)));
      return blob.written.filter((_, i) => heads[i] !== undefined);
    }

    it('keeps only the PDF of the signature that won', async () => {
      const { esign, blob } = makeRecording();
      const { providerRef } = await esign.createEnvelope(envelope);

      const results = await Promise.all([
        esign.resolve(providerRef, 'signed'),
        esign.resolve(providerRef, 'signed'),
      ]);

      const { signedPdfKey } = await esign.getStatus(providerRef);
      expect(results.map((r) => r.signedPdfKey)).toEqual([signedPdfKey, signedPdfKey]);
      expect(blob.written).toHaveLength(2);
      expect(await storedPdfs(blob)).toEqual([signedPdfKey]);
    });

    it('deletes the PDF and does not bring the envelope back if it was erased meanwhile', async () => {
      const { esign, blob, store } = makeRecording();
      const { providerRef } = await esign.createEnvelope(envelope);
      blob.onPut = () => {
        store.delete(providerRef);
        return Promise.resolve();
      };

      await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow(/unknown e-sign envelope/);

      expect(await storedPdfs(blob)).toEqual([]);
      expect(await esign.getEnvelope(providerRef)).toBeUndefined();
    });

    it('deletes the PDF when the write fails', async () => {
      class FailingStore extends MemoryFakeStateStore {
        override replace(): Promise<boolean> {
          return Promise.reject(new Error('database down'));
        }
      }
      const { esign, blob } = makeRecording(new FailingStore());
      const { providerRef } = await esign.createEnvelope(envelope);

      await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow('database down');

      expect(await storedPdfs(blob)).toEqual([]);
    });

    it('keeps the PDF when the write landed but its answer was lost', async () => {
      class LostAnswerStore extends MemoryFakeStateStore {
        override async replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
          await super.replace(ref, expected, next);
          throw new Error('connection lost');
        }
      }
      const { esign, blob } = makeRecording(new LostAnswerStore());
      const { providerRef } = await esign.createEnvelope(envelope);

      await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow('connection lost');

      const { signedPdfKey } = await esign.getStatus(providerRef);
      expect(await storedPdfs(blob)).toEqual([signedPdfKey]);
    });
  });

  it('errors on an unknown envelope', async () => {
    await expect(make().esign.getStatus('nope')).rejects.toThrow(/unknown e-sign envelope/);
  });
});

describe('htmlToText', () => {
  it('strips tags, decodes entities and breaks lines at block ends', () => {
    expect(htmlToText('<style>p{}</style><p>A &amp; B</p><p>C<br>D</p>')).toBe('A & B\nC\nD');
  });
});

it('records an artifact key before writing even when the PUT response is lost', async () => {
  const store = new MemoryFakeStateStore();
  const blob = new MemoryBlobStore();
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store,
  });
  const { providerRef } = await esign.createEnvelope(envelope);
  const put = blob.put.bind(blob);
  const failure = new Error('PUT answer lost');
  let recorded: unknown;
  let key = '';
  blob.put = async (objectKey, body, type) => {
    key = objectKey;
    recorded = await store.get(`fake-artifact-${key}`);
    await put(objectKey, body, type);
    throw failure;
  };
  blob.delete = () => Promise.reject(new Error('storage unavailable'));

  await expect(esign.resolve(providerRef, 'signed')).rejects.toBe(failure);
  expect(recorded).toEqual({ kind: 'esign-artifact', envelopeRef: providerRef, signedPdfKey: key });
  expect(await store.get(`fake-artifact-${key}`)).toMatchObject({
    ...(recorded as object),
    discarded: true,
  });
  expect(await store.get(providerRef)).toMatchObject({ status: 'sent' });
  expect(await blob.head(key)).toBeDefined();
});

it('leaves a promoted PDF alone when the signing reply and envelope are both lost', async () => {
  let key: string | undefined;
  class LostAndErasedStore extends MemoryFakeStateStore {
    override async replace(ref: string, expected: unknown, next: unknown): Promise<boolean> {
      const committed = await super.replace(ref, expected, next);
      if (
        committed &&
        typeof next === 'object' &&
        next !== null &&
        'signedPdfKey' in next &&
        typeof next.signedPdfKey === 'string'
      ) {
        key = next.signedPdfKey;
        // Erasure can remove the envelope while retaining a filed contract.
        this.delete(ref);
      }
      throw new Error('signature reply lost');
    }
  }
  const blob = new MemoryBlobStore();
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store: new LostAndErasedStore(),
  });
  const { providerRef } = await esign.createEnvelope(envelope);
  await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow('signature reply lost');
  expect(key).toBeDefined();
  expect(await blob.head(key ?? '')).toBeDefined();
});

it('keeps an ambiguous PUT discoverable even when immediate deletion would succeed', async () => {
  const store = new MemoryFakeStateStore();
  const blob = new MemoryBlobStore();
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store,
  });
  const { providerRef } = await esign.createEnvelope(envelope);
  const put = blob.put.bind(blob);
  let key = '';
  blob.put = async (objectKey, body, type) => {
    key = objectKey;
    await put(objectKey, body, type);
    throw new Error('PUT outcome unknown');
  };

  await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow('PUT outcome unknown');
  expect(await store.get(`fake-artifact-${key}`)).toMatchObject({
    signedPdfKey: key,
    discarded: true,
  });
});

it('can sign after a storage outage fills every active reservation', async () => {
  const { esign, blob } = make();
  const { providerRef } = await esign.createEnvelope(envelope);
  const put = vi.spyOn(blob, 'put').mockRejectedValue(new Error('storage unavailable'));
  for (let attempt = 0; attempt < 16; attempt++) {
    await expect(esign.resolve(providerRef, 'signed')).rejects.toThrow('storage unavailable');
  }
  put.mockRestore();
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  try {
    await expect(esign.resolve(providerRef, 'signed')).resolves.toMatchObject({ status: 'signed' });
  } finally {
    now.mockRestore();
  }
});

it('cancels a PUT that stops replying and leaves its key when storage lands it late', async () => {
  vi.useFakeTimers();
  const store = new MemoryFakeStateStore();
  const blob = new MemoryBlobStore();
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store,
  });
  const put = blob.put.bind(blob);
  let entered!: (entry: { key: string; stop: AbortSignal | undefined }) => void;
  let resume!: () => void;
  let landed!: () => void;
  const start = new Promise<{ key: string; stop: AbortSignal | undefined }>((resolve) => {
    entered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const written = new Promise<void>((resolve) => {
    landed = resolve;
  });
  blob.put = async (key, bytes, type, stop) => {
    entered({ key, stop });
    await release;
    await put(key, bytes, type);
    landed();
  };
  const { providerRef } = await esign.createEnvelope(envelope);
  const failed = vi.fn();
  const signing = esign.resolve(providerRef, 'signed').catch(failed);
  try {
    const { key, stop } = await start;
    await vi.advanceTimersByTimeAsync(10_001);
    expect(stop?.aborted).toBe(true);
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'signed PDF upload timed out',
      }),
    );
    await blob.delete(key);
    resume();
    await written;
    expect(await blob.head(key)).toBeDefined();
    expect(await store.get(`fake-artifact-${key}`)).toMatchObject({
      signedPdfKey: key,
      discarded: true,
    });
    expect(await esign.getStatus(providerRef)).toEqual({ status: 'sent' });
  } finally {
    resume();
    await signing;
    vi.useRealTimers();
  }
});

it.each([true, false])('replays an envelope and cleans up its PDF (retain=%s)', async (retain) => {
  const { esign, blob } = make();
  const input = { ...envelope, operationId: '23913b37-cc0c-4ecc-8101-59d3469bcf60' };
  const [first, replay] = await Promise.all([
    esign.createEnvelope(input),
    esign.createEnvelope(input),
  ]);
  expect(replay).toEqual(first);
  await expect(esign.createEnvelope({ ...input, html: '<p>Changed</p>' })).rejects.toMatchObject({
    reason: 'request_id_reused',
  });
  const { signedPdfKey } = await esign.resolve(first.providerRef, 'signed');
  if (signedPdfKey === undefined) throw new Error('Expected signed PDF');
  const options = { retainPdfKey: retain ? signedPdfKey : null };
  await esign.cleanup(input.operationId, options);
  await esign.cleanup(input.operationId, options);
  expect((await blob.head(signedPdfKey)) !== undefined).toBe(retain);
  await expect(esign.createEnvelope(input)).rejects.toMatchObject({ name: 'FakeStateUnavailable' });
});

it('retries PDF cleanup after the delete reply is lost', async () => {
  const { esign, blob } = make();
  const input = { ...envelope, operationId: 'a5a86b0c-1bf3-4d3e-89cc-1528b76a7827' };
  const { providerRef } = await esign.createEnvelope(input);
  const { signedPdfKey } = await esign.resolve(providerRef, 'signed');
  if (signedPdfKey === undefined) throw new Error('Expected signed PDF');
  const head = vi.spyOn(blob, 'head');
  const remove = blob.delete.bind(blob);
  const deletion = vi.spyOn(blob, 'delete').mockImplementationOnce(async (key) => {
    await remove(key);
    throw new Error('delete reply lost');
  });

  await expect(esign.cleanup(input.operationId, { retainPdfKey: null })).rejects.toThrow(
    'delete reply lost',
  );
  expect(await esign.getEnvelope(providerRef)).toBeUndefined();
  await esign.cleanup(input.operationId, { retainPdfKey: null });
  expect(head).toHaveBeenNthCalledWith(2, signedPdfKey);
  expect(deletion.mock.calls).toEqual([[signedPdfKey]]);
  expect(await blob.head(signedPdfKey)).toBeUndefined();
});

it.each(['upload', 'cleanup'] as const)(
  'removes the unlinked PDF when %s finishes first',
  async (first) => {
    const { esign, blob } = make();
    const input = { ...envelope, operationId: 'cb167631-51bd-4c82-9073-91972a9923c8' };
    const { providerRef } = await esign.createEnvelope(input);
    const cleanup = () => esign.cleanup(input.operationId, { retainPdfKey: null });
    const put = blob.put.bind(blob);
    const deletion = vi.spyOn(blob, 'delete');
    let key = '';
    blob.put = async (objectKey, body, type) => {
      key = objectKey;
      if (first === 'cleanup') await cleanup();
      await put(objectKey, body, type);
      if (first === 'upload') await cleanup();
    };
    await expect(esign.resolve(providerRef, 'signed')).rejects.toMatchObject({
      name: 'FakeStateUnavailable',
    });
    expect(await blob.head(key)).toBeUndefined();
    expect(deletion.mock.calls).toEqual([[key]]);
  },
);

it('retries deleting a signed PDF when cleanup committed but the reply was lost', async () => {
  const store = new MemoryFakeStateStore();
  const blob = new MemoryBlobStore();
  const options = { expertAppUrl: 'http://localhost:5173', blob, store };
  const esign = new FakeESign({ ...options, env: { NODE_ENV: 'test' } });
  const { providerRef } = await esign.createEnvelope(envelope);
  const { signedPdfKey } = await esign.resolve(providerRef, 'signed');
  if (signedPdfKey === undefined) throw new Error('Expected signed PDF');
  const close = store.cleanup.bind(store);
  vi.spyOn(store, 'cleanup').mockImplementationOnce(async (ref, retain) => {
    await close(ref, retain);
    throw new Error('cleanup reply lost');
  });

  await expect(esign.cleanup(envelope.operationId, { retainPdfKey: null })).rejects.toThrow(
    'cleanup reply lost',
  );
  expect(await blob.head(signedPdfKey)).toBeDefined();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  try {
    await new FakeESign({ ...options, env: { NODE_ENV: 'test' } }).cleanup(envelope.operationId, {
      retainPdfKey: null,
    });
    expect(await blob.head(signedPdfKey)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('does not issue a second object delete when a fenced cleanup key is already absent', async () => {
  const blob = new MemoryBlobStore();
  const store = new MemoryFakeStateStore();
  const remove = vi.spyOn(blob, 'delete');
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store,
  });
  const { providerRef } = await esign.createEnvelope(envelope);
  const { signedPdfKey: key } = await esign.resolve(providerRef, 'signed');
  expect(key).toBeDefined();
  await esign.cleanup(envelope.operationId, { retainPdfKey: null });
  await esign.cleanup(envelope.operationId, { retainPdfKey: null });
  expect(remove.mock.calls).toEqual([[key]]);
});

it('keeps a replacement in-memory PDF claim intact when an expired claimant finishes', async () => {
  const store = new MemoryFakeStateStore();
  const { blob } = make();
  const esign = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
    store,
  });
  const { providerRef } = await esign.createEnvelope(envelope);
  await esign.resolve(providerRef, 'signed');
  const [old] = await store.cleanup(providerRef, null);
  if (old === undefined) throw new Error('Missing original claim');
  expect(await store.cleanup(providerRef, null)).toEqual([]);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  try {
    expect(await store.extendArtifactClaim(old)).toBe(false);
    await store.releaseArtifact(old);
    const [current] = await store.cleanup(providerRef, null);
    if (current === undefined) throw new Error('Missing replacement claim');
    expect(current.token).not.toBe(old.token);
    expect(await store.extendArtifactClaim(old)).toBe(false);
    await store.releaseArtifact(old, false);
    await store.releaseArtifact(old);
    expect(await store.extendArtifactClaim(current)).toBe(true);
    await store.releaseArtifact(current, false);
    expect(await store.cleanup(providerRef, null)).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

it('records a settled in-memory PUT without stealing a live deletion claim', async () => {
  const store = new MemoryFakeStateStore();
  const ref = 'fake-env-49dd344f-63ef-4a9f-8779-0fee85a5cc21';
  const key = 'document/contracts/first.pdf';
  await store.create(ref, { status: 'sent' });
  expect(await store.reserveArtifact(ref, key)).toBe(true);
  const [first] = await store.cleanup(ref, null);
  if (first === undefined) throw new Error('Missing original claim');
  expect(await store.abandonArtifact(ref, key, true)).toBeNull();
  expect(await store.extendArtifactClaim(first)).toBe(true);
  await store.releaseArtifact(first);
  expect(await store.cleanup(ref, null)).toEqual([]);
});
