import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import type { BlobStore } from '../blob.js';
import type { ESignPort } from '../esign.js';
import { MemoryFakeStateStore, isRecord, type FakeStateStore } from './fake-state.js';

export interface Envelope {
  contractId: string;
  html: string;
  signer: { name: string; email: string };
  returnUrl: string;
  status: 'sent' | 'signed' | 'declined';
  signedPdfKey?: string;
}

/**
 * E-signature without a real provider. `createEnvelope` points at a page the
 * expert app serves (`/fake/sign/:ref`); that page calls `resolve`. Signing
 * writes a real PDF of the contract to the blob store under `document/`.
 */
export class FakeESign implements ESignPort {
  private readonly expertAppUrl: string;
  private readonly store: FakeStateStore;
  private readonly blob: BlobStore;

  constructor(opts: { expertAppUrl: string; blob: BlobStore; store?: FakeStateStore }) {
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.blob = opts.blob;
    this.store = opts.store ?? new MemoryFakeStateStore();
  }

  async createEnvelope(a: {
    contractId: string;
    html: string;
    signer: { name: string; email: string };
    returnUrl: string;
  }): Promise<{ providerRef: string; signUrl: string }> {
    const providerRef = `fake-env-${randomUUID()}`;
    await this.store.set(providerRef, { ...a, status: 'sent' });
    return {
      providerRef,
      signUrl: `${this.expertAppUrl}/fake/sign/${providerRef}?return=${encodeURIComponent(a.returnUrl)}`,
    };
  }

  async getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }> {
    const envelope = await this.require(providerRef);
    return envelope.signedPdfKey === undefined
      ? { status: envelope.status }
      : { status: envelope.status, signedPdfKey: envelope.signedPdfKey };
  }

  /** Called by the fake signing page. Signing renders and stores the PDF. */
  async resolve(providerRef: string, outcome: 'signed' | 'declined'): Promise<Envelope> {
    const envelope = await this.require(providerRef);
    if (envelope.status !== 'sent') return envelope; // already final; keep the first answer
    if (outcome === 'declined') {
      const declined: Envelope = { ...envelope, status: 'declined' };
      const recorded = await this.store.replace(providerRef, envelope, declined);
      return recorded ? declined : this.require(providerRef);
    }
    // A key of its own for every try, so cleaning up a failed one can never
    // delete the PDF of one that succeeded.
    const key = `document/contracts/${safeSegment(envelope.contractId)}/${providerRef}-${randomUUID()}-signed.pdf`;
    const pdf = await renderSignedPdf(envelope, new Date());
    await this.blob.put(key, pdf, 'application/pdf');
    const signed: Envelope = { ...envelope, status: 'signed', signedPdfKey: key };
    let recorded: boolean;
    try {
      recorded = await this.store.replace(providerRef, envelope, signed);
    } catch (error) {
      await this.deleteUnlessRecorded(providerRef, key);
      throw error;
    }
    if (recorded) return signed;
    // Someone else answered first, or the expert was erased.
    await this.blob.delete(key);
    return this.require(providerRef);
  }

  /** What the fake signing page shows; undefined for an unknown ref. */
  async getEnvelope(providerRef: string): Promise<Envelope | undefined> {
    const envelope = await this.store.get(providerRef);
    if (envelope === undefined) return undefined;
    if (!isEnvelope(envelope)) throw new Error(`corrupt e-sign envelope: ${providerRef}`);
    return envelope;
  }

  /**
   * After a write that failed: it may still have landed, so look before
   * deleting. If the store cannot be read either, this throws and the PDF
   * stays, because deleting the only signed copy would be worse.
   */
  private async deleteUnlessRecorded(providerRef: string, key: string): Promise<void> {
    const current = await this.getEnvelope(providerRef);
    if (current?.signedPdfKey !== key) await this.blob.delete(key);
  }

  private async require(providerRef: string): Promise<Envelope> {
    const envelope = await this.getEnvelope(providerRef);
    if (envelope === undefined) throw new Error(`unknown e-sign envelope: ${providerRef}`);
    return envelope;
  }
}

function isEnvelope(value: unknown): value is Envelope {
  return (
    isRecord(value) &&
    typeof value.contractId === 'string' &&
    typeof value.html === 'string' &&
    isRecord(value.signer) &&
    typeof value.returnUrl === 'string' &&
    (value.status === 'sent' || value.status === 'signed' || value.status === 'declined')
  );
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_') || '_';
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/** Crude HTML to plain text: enough to put contract wording into a PDF. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*br\s*\/?>|<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e] ?? e)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

/** The standard PDF fonts only cover Latin-1; anything else becomes "?". */
function toLatin1(text: string): string {
  return text.replace(/[^\n\x20-\x7e\xa0-\xff]/g, '?');
}

function wrap(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph.trim() === '') {
      lines.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth || line === '') {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

async function renderSignedPdf(envelope: Envelope, signedAt: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const size = 11;
  const lineHeight = 15;
  const margin = 56;
  const pageSize: [number, number] = [595, 842];
  const maxWidth = pageSize[0] - margin * 2;

  let page = doc.addPage(pageSize);
  let y = pageSize[1] - margin;
  const draw = (line: string, f: PDFFont, s: number): void => {
    if (y < margin) {
      page = doc.addPage(pageSize);
      y = pageSize[1] - margin;
    }
    if (line !== '') page.drawText(line, { x: margin, y, size: s, font: f, color: rgb(0, 0, 0) });
    y -= lineHeight;
  };

  draw(toLatin1(`Contract ${envelope.contractId}`), bold, 16);
  y -= 8;
  for (const line of wrap(toLatin1(htmlToText(envelope.html)), font, size, maxWidth)) {
    draw(line, font, size);
  }
  y -= 16;
  draw('Electronically signed (fake e-sign provider)', bold, size);
  draw(toLatin1(`Signer: ${envelope.signer.name} <${envelope.signer.email}>`), font, size);
  draw(`Signed at: ${signedAt.toISOString()}`, font, size);

  return doc.save();
}
