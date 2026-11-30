import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { FakeESign, htmlToText } from './fake-esign.js';
import { MemoryBlobStore } from './memory-blob.js';

function make(): { esign: FakeESign; blob: MemoryBlobStore } {
  const blob = new MemoryBlobStore();
  return { blob, esign: new FakeESign({ expertAppUrl: 'http://localhost:5173/', blob }) };
}

const envelope = {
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
    expect(status.signedPdfKey).toMatch(/^document\/contracts\/contract-1\/.+\.pdf$/);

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

  it('errors on an unknown envelope', async () => {
    await expect(make().esign.getStatus('nope')).rejects.toThrow(/unknown e-sign envelope/);
  });
});

describe('htmlToText', () => {
  it('strips tags, decodes entities and breaks lines at block ends', () => {
    expect(htmlToText('<style>p{}</style><p>A &amp; B</p><p>C<br>D</p>')).toBe('A & B\nC\nD');
  });
});
