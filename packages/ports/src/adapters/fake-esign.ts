import type { Env } from '@aptura/config';
import { assertFakeAllowed } from './fake-environment.js';
import { randomUUID } from 'node:crypto';
import { BlobPutRejectedError, type BlobStore } from '../blob.js';
import { AgreementTextError, type ESignEnvelopeInput, type ESignPort } from '../esign.js';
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
import {
  canShowInSignedPdf,
  checkSignedPdfTextSize,
  renderSignedPdf,
  validateSignedPdf,
} from './signed-pdf.js';

const PDF_PUT_TIMEOUT_MS = 10_000;
const pdfTimeout = () => new DOMException('signed PDF upload timed out', 'TimeoutError');

export interface Envelope {
  contractId: string;
  html: string;
  contractText?: string;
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

  async createEnvelope(a: ESignEnvelopeInput): Promise<{ providerRef: string; signUrl: string }> {
    assertFakeAllowed(this.env);
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    const providerRef = operationReference('env', a.operationId);
    const { contractId, html, contractText } = a;
    const signer = { name: a.signer?.name, email: a.signer?.email };
    checkSignedPdfTextSize(html);
    if (contractText !== undefined) checkSignedPdfTextSize(contractText);
    if (!canSignAgreement({ html, contractText })) throw new AgreementTextError();
    await validateSignedPdf({
      contractId,
      contractText: contractText === undefined ? htmlToText(html) : contractText,
      signer,
    });
    const saved = await this.store.create(providerRef, {
      kind: 'esign',
      contractId,
      html,
      ...(contractText === undefined ? {} : { contractText }),
      signer,
      returnUrl,
      status: 'sent',
    });
    if (!isEnvelope(saved)) throw new FakeStateUnavailable('e-sign operation is unavailable');
    if (
      saved.contractId !== contractId ||
      saved.html !== html ||
      saved.contractText !== contractText ||
      saved.returnUrl !== returnUrl ||
      saved.signer.name !== signer.name ||
      saved.signer.email !== signer.email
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
    // It may have been saved before agreements had to pass this check.
    if (!canSignAgreement(envelope)) {
      // A decline could have been saved since we read it. The first answer counts.
      const current = await this.require(providerRef);
      if (current.status !== 'sent') return current;
      throw new FakeStateUnavailable('e-sign envelope has no text to sign');
    }
    // A key of its own for every try, so cleaning up a failed one can never
    // delete the PDF of one that succeeded.
    const key = `document/contracts/${randomUUID()}-signed.pdf`;
    const pdf = await renderSignedPdf({
      contractId: envelope.contractId,
      contractText: envelope.contractText ?? htmlToText(envelope.html),
      signer: envelope.signer,
      signedAt: new Date(),
    });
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
    (value.contractText === undefined || typeof value.contractText === 'string') &&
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
  '&apos;': "'",
  '&pound;': '£',
  '&euro;': '€',
  '&dollar;': '$',
  '&yen;': '¥',
  '&nbsp;': ' ',
};

/**
 * The only markup an agreement can use: these tags with no attributes, and
 * comments with no `--` inside. Browsers and `htmlToText` find the same tags
 * and comments, but can still show different text. Browsers close some open
 * tags themselves, which adds line breaks, and they know more entities.
 * Matching never tries the same text twice.
 */
const SIMPLE_MARKUP =
  /<\/?(?:p|div|pre|h[1-6]|ul|ol|li|strong|em|b|i|u|span)>|<br ?\/?>|<!--(?!-?>)[^-]*(?:-[^-]+)*-->/gi;

/**
 * A letter or number that people can see. Some filler letters are blank, and
 * so are the two blank hieroglyphs (U+13441 and U+13442).
 */
const VISIBLE = /(?![\p{Default_Ignorable_Code_Point}\u{13441}\u{13442}])[\p{L}\p{N}]/u;

/**
 * Whether the page and the PDF both have text to sign. It can't tell if that
 * text is a complete agreement, if the page and the PDF show the same text, or
 * if the PDF would have too many pages. Use one saved text for both.
 *
 * The page reads `html` as a browser does. `htmlToText` can read complicated
 * HTML differently, so this refuses anything except simple markup.
 */
export function canSignAgreement({
  html,
  contractText,
}: Pick<Envelope, 'html' | 'contractText'>): boolean {
  try {
    // Check the sizes before reading the text.
    checkSignedPdfTextSize(html);
    if (contractText !== undefined) checkSignedPdfTextSize(contractText);
  } catch {
    return false;
  }
  if (html.replace(SIMPLE_MARKUP, '').includes('<')) return false;

  // Browsers know more entities than `htmlToText`, and some of them are blank.
  const shown = htmlToText(html).replace(/&#?[a-z\d]+;?/gi, '');
  return VISIBLE.test(shown) && (contractText === undefined || VISIBLE.test(contractText));
}

/**
 * Check a whole agreement before saving any work to send it. Throws
 * `AgreementTextError` if it can never be signed: its markup or text isn't
 * allowed, it's too long, or the PDF would change some of its characters.
 * Other errors, such as a missing font, don't mean that the text is wrong.
 *
 * It doesn't compare `html` with `contractText`. Make both from the same text.
 */
export async function checkAgreement(
  input: Pick<ESignEnvelopeInput, 'contractId' | 'html' | 'signer'> & { contractText: string },
): Promise<void> {
  const { contractId, html, contractText } = input;
  const signer = { name: input.signer?.name, email: input.signer?.email };
  const fits = await canShowInSignedPdf({ contractId, contractText, signer });
  if (!fits || !canSignAgreement({ html, contractText })) throw new AgreementTextError();
}

/** Like a regular expression anchored to each end, but always takes linear time. */
function trimEnds(text: string): string {
  const blank = ' \t\r\n';
  let start = 0;
  let end = text.length;
  while (start < end && blank.includes(text.charAt(start))) start++;
  while (end > start && blank.includes(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

/** Convert the legacy envelope's markup to visible text. */
export function htmlToText(html: string): string {
  checkSignedPdfTextSize(html);
  const pieces: string[] = [];
  let start = 0;
  let hidden: string | undefined;
  const tags =
    /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)\b(?:[^<>"']|"[^"<]*"|'[^'<]*')*>|<![^<>]*>/gi;
  for (const match of html.matchAll(tags)) {
    const [tag, closing, name] = match;
    const element = name?.toLowerCase();
    if (!hidden) {
      pieces.push(html.slice(start, match.index));
      if (!closing && (element === 'style' || element === 'script')) hidden = element;
      if (element === 'br' || (closing && /^(?:p|div|h[1-6]|li|tr)$/.test(element ?? ''))) {
        pieces.push('\n');
      }
    } else if (closing && element === hidden) {
      hidden = undefined;
    }
    start = match.index + tag.length;
  }
  if (!hidden) pieces.push(html.slice(start));

  const text = pieces
    .join('')
    .replace(/&(?:[a-z]+|#(?:\d+|x[\da-f]+));/gi, (entity) => {
      if (Object.hasOwn(ENTITIES, entity)) return ENTITIES[entity] ?? entity;
      const numeric = /^&#(x)?([\da-f]+);$/i.exec(entity);
      if (!numeric?.[2]) return entity;
      const point = Number.parseInt(numeric[2], numeric[1] ? 16 : 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t\n]*\n/g, '\n\n');
  return trimEnds(text);
}
