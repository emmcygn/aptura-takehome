import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { AgreementTextError } from '../esign.js';
import { canSignAgreement, checkAgreement, FakeESign, htmlToText } from './fake-esign.js';
import { MemoryFakeStateStore } from './fake-state.js';
import { MemoryBlobStore } from './memory-blob.js';
import { normaliseSpaces, readPdfPages } from './signed-pdf-test-text.js';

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

  async function sign(input: typeof envelope & { contractText?: string }) {
    const { esign, blob } = make();
    const { providerRef } = await esign.createEnvelope(input);
    const result = await esign.resolve(providerRef, 'signed');
    if (!result.signedPdfKey) throw new Error('Missing signed PDF');
    return blob.get(result.signedPdfKey);
  }

  it.each([
    '£52.50 (GBP) per hour.',
    '€100 (EUR) per task. This rate does not guarantee any volume of work.',
    '$95 (USD) per case. This rate does not guarantee any volume of work.',
    '₹2,500 (INR) fixed fee.',
    '¥5,000 (JPY) per task. This rate does not guarantee any volume of work.',
  ])('renders exactly the saved pay terms %s', async (pay) => {
    const contractText = `Fees for this engagement: ${pay}\nAddress: 23 <East> Avenue & Lane`;
    const [page] = await readPdfPages(await sign({ ...envelope, contractText }));
    if (!page) throw new Error('Missing signed PDF page');
    const lines = page.drawn.map(({ text }) => text);
    const signature = lines.indexOf('Electronically signed (fake e-sign provider)');
    expect(signature).toBeGreaterThan(1);
    expect(normaliseSpaces(lines.slice(1, signature).join(' '))).toBe(
      normaliseSpaces(contractText),
    );
    expect(page.subsetSize).toBeLessThan(100);
  });

  it('draws mixed scripts, combining marks and visible code points for unsupported text', async () => {
    const signer = { ...envelope.signer, name: 'Jose\u0301 Ελληνικά Илья q\u0301' };
    const html = '<p>Οδός Μουσών, улица Мира &#x20B9; &#163;</p><p>同意 عربي 😀</p>';
    const [page] = await readPdfPages(await sign({ ...envelope, html, signer }));
    const text = page?.drawn.map(({ text }) => text).join('') ?? '';
    expect(text).toContain('Οδός Μουσών, улица Мира ₹ £');
    expect(text).toContain('[U+540C][U+610F] [U+0639][U+0631][U+0628][U+064A] [U+1F600]');
    expect(text).toContain(signer.name);
  });

  it('wraps long words and names within margins and preserves text across pages', async () => {
    const word = 'W'.repeat(220);
    const html = Array.from(
      { length: 120 },
      (_, i) => `<p>Clause ${i} begins and ends here.</p>`,
    ).join('');
    const pages = await readPdfPages(
      await sign({
        ...envelope,
        html: `<p>${word}</p>${html}`,
        signer: { ...envelope.signer, name: word },
      }),
    );
    expect(pages.length).toBeGreaterThan(2);
    const drawn = pages.flatMap((page) => page.drawn);
    expect(drawn.map(({ text }) => text).join('')).toContain(`Clause 119 begins and ends here.`);
    expect(
      drawn
        .map(({ text }) => text)
        .join('')
        .split(word),
    ).toHaveLength(3);
    for (const page of pages) {
      for (const line of page.drawn) {
        expect(line.x).toBeGreaterThanOrEqual(56);
        expect(line.y).toBeGreaterThanOrEqual(56);
        expect(line.y).toBeLessThanOrEqual(page.height - 56);
        expect(line.x + 11 * (line.text.split('W').length - 1)).toBeLessThanOrEqual(
          page.width - 56,
        );
      }
    }
  });

  it('keeps invisible formatting visible and omits legacy HTML comments', async () => {
    const html = '<!-- <b>private comment</b> --><p>Address: &lt;A&gt; &amp; &euro;</p>\uFEFF';
    const [page] = await readPdfPages(await sign({ ...envelope, html }));
    const text = page?.drawn.map(({ text }) => text).join(' ') ?? '';
    expect(text).toContain('Address: <A> & € [U+FEFF]');
    expect(text).not.toContain('private comment');
  });

  it('checks input and page limits before creating an envelope or uploading', async () => {
    const { esign, blob } = make();
    const put = vi.spyOn(blob, 'put');
    const inputs = ['x'.repeat(200_000), 'paragraph\n'.repeat(2_000)];
    for (const contractText of inputs) {
      await expect(esign.createEnvelope({ ...envelope, contractText })).rejects.toThrow(
        'Signed PDF exceeds the size limit',
      );
    }
    expect(put).not.toHaveBeenCalled();
    await expect(esign.createEnvelope(envelope)).resolves.toHaveProperty('providerRef');
  });

  it('includes the saved text snapshot in operation identity', async () => {
    const { esign } = make();
    await esign.createEnvelope({ ...envelope, contractText: 'Original text' });
    await expect(
      esign.createEnvelope({ ...envelope, contractText: 'Revised text' }),
    ).rejects.toMatchObject({
      name: 'ProviderRequestIdReusedError',
    });
  });

  it('renders identical bytes and SHA-256 for the same signing inputs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      const first = await sign(envelope);
      const second = await sign(envelope);
      expect(second).toEqual(first);
      expect(createHash('sha256').update(second).digest('hex')).toBe(
        createHash('sha256').update(first).digest('hex'),
      );
    } finally {
      vi.useRealTimers();
    }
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

describe('an agreement with no text to sign', () => {
  const { contractId, html, signer, returnUrl } = envelope;
  const saved = { kind: 'esign', contractId, html, signer, returnUrl };
  // Hard to see in this file, so use their code points.
  const chars = (...codes: number[]) => String.fromCodePoint(...codes);
  const blank: [string, { html: string; contractText?: string }][] = [
    ['a full blank hieroglyph', { html: `<p>${chars(0x13441)}</p>` }],
    ['a half blank hieroglyph', { html: `<p>${chars(0x13442)}</p>` }],
    ['a blank hieroglyph as an entity', { html: '<p>&#x13441;&#78914;</p>' }],
    ['a blank hieroglyph in the PDF', { html: '<p>Terms</p>', contractText: chars(0x13441) }],
    ['another blank in the PDF', { html: '<p>Terms</p>', contractText: chars(0x13442) }],
    ['nothing', { html: '' }],
    ['spaces and line breaks', { html: '<p> \n\t&nbsp;</p><br>' }],
    ['only punctuation', { html: '<p>--- ... ***</p>' }],
    ['zero-width characters', { html: `<p>${chars(0x200b, 0x2060, 0xfeff)}&#8203;</p>` }],
    [
      'letters that show as blank',
      { html: `<p>${chars(0x3164, 0x115f, 0x1160, 0xffa0, 0x2800)}</p>` },
    ],
    ['an entity only browsers know', { html: '<p>&ZeroWidthSpace;&NoBreak;</p>' }],
    ['a number entity with no semicolon', { html: '<p>&#8203</p>' }],
    ['only a comment', { html: '<!-- Agreement terms -->' }],
    ['an unclosed comment', { html: '<!-- Agreement terms' }],
    ['only a script', { html: '<script>Agreement terms</script>' }],
    ['only styles', { html: '<style>.terms { color: red }</style>' }],
    ['blank page text but not blank PDF text', { html: '<p> </p>', contractText: 'Terms' }],
    [
      'blank PDF text but not blank page text',
      { html: '<p>Terms</p>', contractText: ` ${chars(0x200b)}` },
    ],
  ];
  // A browser can read these differently, so only simple HTML is allowed.
  const different: [string, { html: string; contractText?: string }][] = [
    ['col', { html: '<col>Terms' }],
    ['hidden between quotes in names', { html: '<p a" hidden b">Terms</p>' }],
    ['a quoted value that never closes', { html: '<p a" b=">Terms' }],
    ['a comment that closes at once', { html: '<!--><p hidden>-->Terms' }],
    ['a comment that closes after one dash', { html: '<!---><p hidden>-->Terms' }],
    ['a comment that closes with --!>', { html: '<!-- --!><p hidden>-->Terms' }],
    ['a comment in style', { html: '<style><!--</style><p hidden>--></style>Terms' }],
    ['a comment in title', { html: '<title><!--</title><p hidden>-->Terms' }],
    ['a longer style closing tag', { html: '<style></style->Terms' }],
    ['a longer style tag', { html: '<style.x><script></style>Terms' }],
    ['CDATA in SVG', { html: '<svg><style><![CDATA[></style>Terms]]>' }],
    ['any attribute', { html: '<p title="not hidden ">Terms</p>' }],
    ['a tag that only starts like an allowed one', { html: '<pre-x>Terms</pre-x>' }],
    ['a link', { html: '<a>Terms</a>' }],
    ['an unescaped <', { html: '<p>1 < 2</p>' }],
    ['a full HTML document', { html: '<!doctype html><html><body>Terms</body></html>' }],
    ['hidden', { html: '<p hidden>Terms</p>' }],
    ['HIDDEN with a value', { html: '<p class="a" HIDDEN="">Terms</p>' }],
    ['hidden straight after a quote', { html: '<p title=">"hidden>Terms</p>' }],
    ['hidden after a slash', { html: '<p/hidden>Terms</p>' }],
    ['template', { html: '<template>Terms</template>' }],
    ['noscript', { html: '<noscript>Terms</noscript>' }],
    ['a comment that starts with <?', { html: '<?Terms>' }],
    ['a comment that starts with </', { html: '</ Terms>' }],
    ['an unfinished tag', { html: '<p title="Terms' }],
  ];

  it.each([...blank, ...different])('cannot be sent: %s', async (_name, text) => {
    const store = new MemoryFakeStateStore();
    const esign = new FakeESign({
      env: { NODE_ENV: 'test' },
      expertAppUrl: 'http://localhost:5173/',
      blob: new MemoryBlobStore(),
      store,
    });
    const create = vi.spyOn(store, 'create');
    // Its own error, so callers can tell it from a lost reply.
    const error: unknown = await esign
      .createEnvelope({ ...envelope, ...text })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AgreementTextError);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([...blank, ...different])(
    'cannot be signed if it was saved earlier, but can be declined: %s',
    async (_name, text) => {
      const store = new MemoryFakeStateStore();
      const blob = new MemoryBlobStore();
      const esign = new FakeESign({
        env: { NODE_ENV: 'test' },
        expertAppUrl: 'http://localhost:5173/',
        blob,
        store,
      });
      const put = vi.spyOn(blob, 'put');
      const before = { ...saved, ...text, status: 'sent' };
      await store.create('env-old', before);
      const reserve = vi.spyOn(store, 'reserveArtifact');
      const replace = vi.spyOn(store, 'replace');

      expect(canSignAgreement(before)).toBe(false);
      await expect(esign.resolve('env-old', 'signed')).rejects.toMatchObject({
        name: 'FakeStateUnavailable',
      });
      expect(await store.get('env-old')).toEqual(before);
      expect(put).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(await esign.resolve('env-old', 'declined')).toMatchObject({ status: 'declined' });
    },
  );

  it('returns a decline that was saved while signing was being refused', async () => {
    const store = new MemoryFakeStateStore();
    const esign = new FakeESign({
      env: { NODE_ENV: 'test' },
      expertAppUrl: 'http://localhost:5173/',
      blob: new MemoryBlobStore(),
      store,
    });
    const before = { ...saved, html: '', status: 'sent' };
    const declined = { ...before, status: 'declined', answerId: 'answer-1' };
    await store.create('env-old', before);
    // Signing reads the envelope, then another request declines it.
    const get = store.get.bind(store);
    vi.spyOn(store, 'get').mockImplementationOnce(async (ref) => {
      const read = await get(ref);
      expect(await store.replace(ref, before, declined)).toBe(true);
      return read;
    });
    expect(await esign.resolve('env-old', 'signed')).toEqual(declined);
  });

  it.each([
    ['html', { html: `<p>${'A'.repeat(200_000)}</p>` }],
    ['html beside PDF text', { html: `<p>${'A'.repeat(200_000)}</p>`, contractText: 'Terms' }],
    ['PDF text', { html: '<p>Terms</p>', contractText: ' '.repeat(200_000) }],
  ])('refuses %s over the size limit before reading it', async (_name, text) => {
    const store = new MemoryFakeStateStore();
    const esign = new FakeESign({
      env: { NODE_ENV: 'test' },
      expertAppUrl: 'http://localhost:5173/',
      blob: new MemoryBlobStore(),
      store,
    });
    await expect(esign.createEnvelope({ ...envelope, ...text })).rejects.toThrow(
      'Signed PDF exceeds the size limit',
    );
    await store.create('env-old', { ...saved, ...text, status: 'sent' });
    await expect(esign.resolve('env-old', 'signed')).rejects.toMatchObject({
      name: 'FakeStateUnavailable',
    });
  });

  it.each([
    ['a long tag name', `<a${'-a'.repeat(63_000)}`, false],
    ['a long run of line breaks', `<pre>A${'\r'.repeat(120_000)}B</pre>`, true],
    ['many comment starts', '<!--'.repeat(31_000), false],
    ['many < characters', '<'.repeat(127_000), false],
  ] as const)('checks %s quickly', (_name, html, allowed) => {
    const start = performance.now();
    expect(canSignAgreement({ html })).toBe(allowed);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it.each(['signed', 'declined'] as const)(
    'keeps an answer that was already %s',
    async (status) => {
      const store = new MemoryFakeStateStore();
      const esign = new FakeESign({
        env: { NODE_ENV: 'test' },
        expertAppUrl: 'http://localhost:5173/',
        blob: new MemoryBlobStore(),
        store,
      });
      await store.create('env-old', { ...saved, html: '', status });
      expect(await esign.resolve('env-old', 'signed')).toMatchObject({ status });
    },
  );

  it.each([
    ['one letter', { html: 'A' }],
    ['one number', { html: '<p>1</p>' }],
    ['another script', { html: '<p>契約</p>' }],
    ['escaped text in pre', { html: '<pre>&lt;hidden&gt; terms &amp; more</pre>' }],
    ['the word hidden in text', { html: '<p>Hidden defects and hidden costs</p>' }],
    ['simple tags', { html: '<H2>Terms</H2><ul><li><strong>One</strong><br/>Two</li></ul>' }],
    ['a normal comment', { html: '<!-- a <b>private</b> note - not shown --><p>Terms</p>' }],
    ['separate page and PDF text', { html: '<p>Terms</p>', contractText: 'Terms' }],
  ])('can still be sent and signed when it has text: %s', async (_name, text) => {
    const { esign } = make();
    const { providerRef } = await esign.createEnvelope({ ...envelope, ...text });
    expect(await esign.resolve(providerRef, 'signed')).toMatchObject({ status: 'signed' });
  });
});

describe('checkAgreement', () => {
  const agreement = (contractText: string, signer = envelope.signer) => ({
    contractId: envelope.contractId,
    html: `<pre>${contractText.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`,
    contractText,
    signer,
  });

  it.each([
    ['plain text', 'Services Agreement\n\n  1. Terms'],
    ['pay in several currencies', 'EUR €450.00, INR ₹1,000 and GBP £20 per case'],
    ['markup characters', 'Fee < 10 & more'],
    ['accents', 'Zoë Ångström and José'],
  ])('accepts %s', async (_name, contractText) => {
    await expect(checkAgreement(agreement(contractText))).resolves.toBeUndefined();
  });

  it.each([
    ['no visible text', ' \n--- '],
    ['text the PDF has no letters for', 'Terms for 李雷'],
    ['right-to-left control characters', `Fee 10${String.fromCodePoint(0x202e)}`],
    ['a control character', `Terms${String.fromCodePoint(0x80)}`],
    ['an emoji', `Terms ${String.fromCodePoint(0x1f600)}`],
    // The PDF changes all of these, so it wouldn't match the page.
    ['a tab', 'Terms\tHours'],
    ['a carriage return', 'Terms\r\nHours'],
    ['a line separator', `Terms${String.fromCodePoint(0x2028)}Hours`],
    ['too much text', 'a'.repeat(128_001)],
    ['too many pages', `Terms${'\n'.repeat(2_000)}end`],
  ])('refuses %s', async (_name, contractText) => {
    await expect(checkAgreement(agreement(contractText))).rejects.toBeInstanceOf(
      AgreementTextError,
    );
  });

  it.each([
    ['name', { ...envelope.signer, name: '李雷' }],
    ['email', { ...envelope.signer, email: '李雷@example.test' }],
    ['name, which is too long with the text', { ...envelope.signer, name: 'A'.repeat(128_000) }],
  ])("refuses a signer's %s", async (_name, signer) => {
    await expect(checkAgreement(agreement('Terms', signer))).rejects.toBeInstanceOf(
      AgreementTextError,
    );
  });

  it('refuses HTML that the page could show differently', async () => {
    await expect(
      checkAgreement({ ...agreement('Terms'), html: '<p hidden>Terms</p>' }),
    ).rejects.toBeInstanceOf(AgreementTextError);
  });

  it('does not call a programming mistake a text problem', async () => {
    const broken = { ...agreement('Terms'), signer: undefined as never };
    await expect(checkAgreement(broken)).rejects.toThrow(TypeError);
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
