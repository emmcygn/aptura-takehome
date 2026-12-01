import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { BlobPutRejectedError, type BlobStore } from '../blob.js';
import type { ESignPort } from '../esign.js';
import { ProviderRequestIdReusedError } from '../identity.js';
import {
  FakeStateUnavailable,
  operationReference,
  MemoryFakeStateStore,
  isRecord,
  safeReturnUrl,
  type FakeStateStore,
  type FakePdfClaim,
} from './fake-state.js';

const PDF_PUT_TIMEOUT_MS = 10_000;
const pdfTimeout = () => new DOMException('signed PDF upload timed out', 'TimeoutError');

export interface Envelope {
  contractId: string;
  html: string;
  signer: { name: string; email: string };
  returnUrl: string;
  status: 'sent' | 'signed' | 'declined';
  signedPdfKey?: string;
  answerId?: string;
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

  private readonly env: Pick<Env, 'NODE_ENV'>;

  constructor(opts: {
    env: Pick<Env, 'NODE_ENV'>;
    expertAppUrl: string;
    blob: BlobStore;
    store?: FakeStateStore;
  }) {
    assertFakeAllowed(opts.env);
    this.env = opts.env;
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.blob = opts.blob;
    this.store = opts.store ?? new MemoryFakeStateStore();
  }

  async createEnvelope(a: {
    operationId: string;
    contractId: string;
    html: string;
    signer: { name: string; email: string };
    returnUrl: string;
  }): Promise<{ providerRef: string; signUrl: string }> {
    assertFakeAllowed(this.env);
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    const providerRef = operationReference('env', a.operationId);
    const {
      contractId,
      html,
      signer: { name, email },
    } = a;
    const saved = await this.store.create(providerRef, {
      kind: 'esign',
      contractId,
      html,
      signer: { name, email },
      returnUrl,
      status: 'sent',
    });
    if (!isEnvelope(saved)) throw new FakeStateUnavailable('e-sign operation is unavailable');
    if (
      saved.contractId !== contractId ||
      saved.html !== html ||
      saved.returnUrl !== returnUrl ||
      saved.signer.name !== name ||
      saved.signer.email !== email
    ) {
      throw new ProviderRequestIdReusedError();
    }
    return {
      providerRef,
      signUrl: `${this.expertAppUrl}/fake/sign/${providerRef}?return=${encodeURIComponent(returnUrl)}`,
    };
  }

  async cleanup(
    operationId: string,
    { retainPdfKey }: { retainPdfKey: string | null },
  ): Promise<void> {
    assertFakeAllowed(this.env);
    const ref = operationReference('env', operationId);
    const claims = await this.store.cleanup(ref, retainPdfKey);
    let failure: { error: unknown } | undefined;
    for (const claim of claims) {
      try {
        await this.deleteArtifact(claim);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure !== undefined) throw failure.error;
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
  async resolve(
    providerRef: string,
    outcome: 'signed' | 'declined',
    answerId?: string,
  ): Promise<Envelope> {
    const envelope = await this.require(providerRef);
    if (envelope.status !== 'sent') return envelope; // already final; keep the first answer
    const answer = answerId === undefined ? envelope : { ...envelope, answerId };
    if (outcome === 'declined') {
      const declined: Envelope = { ...answer, status: 'declined' };
      const recorded = await this.store.replace(providerRef, envelope, declined);
      return recorded ? declined : this.requireAnswer(providerRef);
    }
    // A key of its own for every try, so cleaning up a failed one can never
    // delete the PDF of one that succeeded.
    const key = `document/contracts/${randomUUID()}-signed.pdf`;
    const pdf = await renderSignedPdf(envelope, new Date());
    const putUntil = performance.now() + PDF_PUT_TIMEOUT_MS;
    if (!(await this.store.reserveArtifact(providerRef, key))) {
      return this.requireAnswer(providerRef);
    }
    const signed: Envelope = { ...answer, status: 'signed', signedPdfKey: key };
    try {
      await putWithDeadline(this.blob, key, pdf, putUntil);
    } catch (error) {
      // The PUT could still land. Fence promotion and leave the durable key
      // for delayed deletion or erasure, even if an immediate delete could run.
      if (error instanceof BlobPutRejectedError) {
        await this.discardArtifact(providerRef, key).catch(() => undefined);
      } else {
        await this.store.abandonArtifact(providerRef, key).catch(() => undefined);
      }
      throw error;
    }
    try {
      if (await this.store.replace(providerRef, envelope, signed)) return signed;
    } catch (error) {
      // A failed state update may have committed. Fence before deleting.
      await this.discardArtifact(providerRef, key).catch(() => undefined);
      throw error;
    }
    await this.discardArtifact(providerRef, key);
    return this.requireAnswer(providerRef);
  }

  private async requireAnswer(providerRef: string): Promise<Envelope> {
    const current = await this.require(providerRef);
    if (current.status === 'sent') throw new FakeStateUnavailable('e-sign envelope is unavailable');
    return current;
  }

  /** What the fake signing page shows; undefined for an unknown ref. */
  async getEnvelope(providerRef: string): Promise<Envelope | undefined> {
    assertFakeAllowed(this.env);
    const envelope = await this.store.get(providerRef);
    if (envelope === undefined) return undefined;
    if (!isEnvelope(envelope)) return undefined;
    try {
      safeReturnUrl(envelope.returnUrl, this.expertAppUrl);
      return envelope;
    } catch {
      return undefined;
    }
  }

  private async discardArtifact(providerRef: string, key: string): Promise<void> {
    // An ambiguous write can have promoted the artifact. A missing reservation
    // can mean promotion or erasure, so only delete after fencing promotion.
    const claim = await this.store.abandonArtifact(providerRef, key, true);
    if (claim !== null) await this.deleteArtifact(claim);
  }

  private async deleteArtifact(claim: FakePdfClaim): Promise<void> {
    try {
      if ((await this.blob.head(claim.key)) !== undefined) {
        if (!(await this.store.extendArtifactClaim(claim))) return;
        await this.blob.delete(claim.key);
      }
    } catch (error) {
      await this.store.releaseArtifact(claim, false).catch(() => undefined);
      throw error;
    }
    await this.store.releaseArtifact(claim);
  }

  private async require(providerRef: string): Promise<Envelope> {
    const envelope = await this.getEnvelope(providerRef);
    if (envelope === undefined) throw new FakeStateUnavailable('unknown e-sign envelope');
    return envelope;
  }
}

function isEnvelope(value: unknown): value is Envelope {
  return (
    isRecord(value) &&
    (value.kind === undefined || value.kind === 'esign') &&
    typeof value.contractId === 'string' &&
    typeof value.html === 'string' &&
    isRecord(value.signer) &&
    typeof value.signer.name === 'string' &&
    typeof value.signer.email === 'string' &&
    (value.signedPdfKey === undefined || typeof value.signedPdfKey === 'string') &&
    typeof value.returnUrl === 'string' &&
    (value.answerId === undefined || typeof value.answerId === 'string') &&
    (value.status === 'sent' || value.status === 'signed' || value.status === 'declined')
  );
}

async function putWithDeadline(
  blob: BlobStore,
  key: string,
  pdf: Uint8Array,
  until: number,
): Promise<void> {
  const ms = until - performance.now();
  if (ms <= 0) throw pdfTimeout();
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = pdfTimeout();
          stop.abort(error);
          reject(error);
        }, ms);
      }),
      blob.put(key, pdf, 'application/pdf', stop.signal),
    ]);
    if (performance.now() >= until) {
      const error = pdfTimeout();
      stop.abort(error);
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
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
