import { createHmac, createPrivateKey, createSign, type KeyObject } from 'node:crypto';
// Types only: a value import would pull the env reader into worker bundles.
import type { Env } from '@aptura/config';
import type { BlobStore } from '../blob.js';
import { AgreementTextError, type ESignEnvelopeInput, type ESignPort } from '../esign.js';
import { ProviderRequestIdReusedError } from '../identity.js';
import type { Logger } from '../logger.js';
import { safeReturnUrl } from './fake-state.js';
import {
  headerValue,
  ProviderStateStore,
  sameSignature,
  type WebhookHeaders,
  type WebhookReceiver,
  type WebhookResult,
} from './provider-state.js';
import { renderAgreementPdf } from './signed-pdf.js';

/** DocuSign's developer sandbox; the same value as `DOCUSIGN_SANDBOX_BASE_URI` in @aptura/config. */
export const DOCUSIGN_SANDBOX_BASE_URI = 'https://demo.docusign.net';
/** DocuSign's developer-sandbox OAuth host, paired with `DOCUSIGN_SANDBOX_BASE_URI`. */
export const DOCUSIGN_SANDBOX_AUTH_HOST = 'account-d.docusign.com';
/** Connect retries a failed delivery; anything older than this is refused as a replay. */
export const DOCUSIGN_REPLAY_WINDOW_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 15_000;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const ENVELOPE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DocuSignSettings {
  integrationKey: string;
  userId: string;
  accountId: string;
  privateKey: KeyObject;
  baseUri: string;
  hmacKey: string;
}

type DocuSignEnv = Pick<
  Env,
  | 'DOCUSIGN_INTEGRATION_KEY'
  | 'DOCUSIGN_USER_ID'
  | 'DOCUSIGN_ACCOUNT_ID'
  | 'DOCUSIGN_PRIVATE_KEY'
  | 'DOCUSIGN_BASE_URI'
  | 'DOCUSIGN_HMAC_KEY'
>;

/**
 * The checked settings, or the names of the ones missing or invalid. Never
 * includes a value. Only the developer sandbox is accepted.
 */
export function docuSignSettings(
  env: DocuSignEnv,
): { ok: true; settings: DocuSignSettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const required = [
    'DOCUSIGN_INTEGRATION_KEY',
    'DOCUSIGN_USER_ID',
    'DOCUSIGN_ACCOUNT_ID',
    'DOCUSIGN_PRIVATE_KEY',
    'DOCUSIGN_HMAC_KEY',
  ] as const;
  for (const name of required) if (env[name] === undefined) problems.push(`${name} missing`);
  const baseUri = (env.DOCUSIGN_BASE_URI ?? '').replace(/\/+$/, '');
  if (baseUri !== DOCUSIGN_SANDBOX_BASE_URI) problems.push('DOCUSIGN_BASE_URI is not the sandbox');
  let privateKey: KeyObject | undefined;
  if (env.DOCUSIGN_PRIVATE_KEY !== undefined) {
    try {
      // Secrets Manager's console often keeps a pasted PEM on one line with literal \n.
      privateKey = createPrivateKey(env.DOCUSIGN_PRIVATE_KEY.replace(/\\n/g, '\n'));
      if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
    } catch {
      problems.push('DOCUSIGN_PRIVATE_KEY is not an RSA private key');
    }
  }
  for (const name of ['DOCUSIGN_USER_ID', 'DOCUSIGN_ACCOUNT_ID'] as const) {
    const value = env[name];
    if (value !== undefined && !ENVELOPE_ID.test(value)) problems.push(`${name} is not a GUID`);
  }
  if (problems.length > 0 || privateKey === undefined) return { ok: false, problems };
  return {
    ok: true,
    settings: {
      integrationKey: env.DOCUSIGN_INTEGRATION_KEY!,
      userId: env.DOCUSIGN_USER_ID!,
      accountId: env.DOCUSIGN_ACCOUNT_ID!,
      privateKey,
      baseUri,
      hmacKey: env.DOCUSIGN_HMAC_KEY!,
    },
  };
}

interface OperationRecord {
  envelopeId: string;
  contractId: string;
  signerEmail: string;
  returnUrl: string;
}

interface EnvelopeRecord {
  status: 'sent' | 'signed' | 'declined';
  signedPdfKey?: string;
  updatedAt: string;
}

export class DocuSignError extends Error {
  constructor(
    readonly step: 'token' | 'envelope' | 'view' | 'status' | 'document' | 'void',
    readonly status: number,
  ) {
    // The step and HTTP status only: never the provider's response body.
    super(`DocuSign ${step} failed (${status})`);
    this.name = 'DocuSignError';
  }
}

export interface DocuSignOptions {
  settings: DocuSignSettings;
  blob: BlobStore;
  expertAppUrl: string;
  /** Envelopes made before the keys were set, by the fake this adapter replaced. */
  legacy: ESignPort;
  fetch?: typeof fetch;
  now?: () => Date;
  logger?: Logger;
}

/**
 * DocuSign eSignature, developer sandbox only. Embedded signing: the expert
 * signs inside DocuSign's recipient view and comes back to `returnUrl`. A
 * Connect webhook (HMAC) records the answer and stores the completed PDF at
 * the same S3 path as the fake (`document/contracts/`).
 */
export class DocuSignESign implements ESignPort, WebhookReceiver {
  private readonly settings: DocuSignSettings;
  private readonly blob: BlobStore;
  private readonly expertAppUrl: string;
  private readonly legacy: ESignPort;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly state: ProviderStateStore;
  private token: { value: string; until: number } | undefined;

  constructor(opts: DocuSignOptions) {
    this.settings = opts.settings;
    this.blob = opts.blob;
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.legacy = opts.legacy;
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? (() => new Date());
    this.state = new ProviderStateStore(opts.blob, 'docusign');
  }

  async createEnvelope(a: ESignEnvelopeInput): Promise<{ providerRef: string; signUrl: string }> {
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    const saved = await this.state.read<OperationRecord>('operations', a.operationId);
    let envelopeId: string;
    if (saved !== undefined) {
      if (
        saved.contractId !== a.contractId ||
        saved.signerEmail !== a.signer.email ||
        saved.returnUrl !== returnUrl
      ) {
        throw new ProviderRequestIdReusedError();
      }
      envelopeId = saved.envelopeId;
    } else {
      const contractText = a.contractText ?? stripTags(a.html);
      if (contractText.trim() === '') throw new AgreementTextError();
      const pdf = await renderAgreementPdf({
        contractId: a.contractId,
        contractText,
        signer: a.signer,
      }).catch(() => {
        throw new AgreementTextError();
      });
      const created = await this.api<{ envelopeId?: unknown }>('envelope', 'POST', '/envelopes', {
        emailSubject: 'Please sign your Aptura agreement',
        status: 'sent',
        documents: [
          {
            documentId: '1',
            name: 'Aptura agreement.pdf',
            fileExtension: 'pdf',
            documentBase64: Buffer.from(pdf).toString('base64'),
          },
        ],
        recipients: {
          signers: [
            {
              recipientId: '1',
              routingOrder: '1',
              name: a.signer.name,
              email: a.signer.email,
              // Embedded: DocuSign sends no email and only we can open the signing view.
              clientUserId: a.operationId,
              tabs: {
                signHereTabs: [
                  { anchorString: 'Signer:', anchorYOffset: '-20', anchorUnits: 'pixels' },
                ],
              },
            },
          ],
        },
        customFields: {
          textCustomFields: [
            { name: 'aptura_operation_id', value: a.operationId, show: 'false', required: 'false' },
          ],
        },
      });
      if (typeof created.envelopeId !== 'string' || !ENVELOPE_ID.test(created.envelopeId)) {
        throw new DocuSignError('envelope', 502);
      }
      envelopeId = created.envelopeId;
      await this.state.write('operations', a.operationId, {
        envelopeId,
        contractId: a.contractId,
        signerEmail: a.signer.email,
        returnUrl,
      } satisfies OperationRecord);
      await this.state.write('envelopes', envelopeId, {
        status: 'sent',
        updatedAt: this.now().toISOString(),
      } satisfies EnvelopeRecord);
    }
    // A recipient view is single-use and short-lived, so make a new one each time.
    const view = await this.api<{ url?: unknown }>(
      'view',
      'POST',
      `/envelopes/${envelopeId}/views/recipient`,
      {
        returnUrl,
        authenticationMethod: 'none',
        email: a.signer.email,
        userName: a.signer.name,
        clientUserId: a.operationId,
      },
    );
    if (typeof view.url !== 'string' || !view.url.startsWith('https://')) {
      throw new DocuSignError('view', 502);
    }
    return { providerRef: envelopeId, signUrl: view.url };
  }

  async getStatus(
    providerRef: string,
  ): Promise<{ status: 'sent' | 'signed' | 'declined'; signedPdfKey?: string }> {
    if (!ENVELOPE_ID.test(providerRef)) return this.legacy.getStatus(providerRef);
    const saved = await this.state.read<EnvelopeRecord>('envelopes', providerRef);
    if (saved !== undefined && saved.status !== 'sent') return answerOf(saved);
    // No webhook yet (or it was lost): ask DocuSign directly.
    const envelope = await this.api<{ status?: unknown }>(
      'status',
      'GET',
      `/envelopes/${providerRef}`,
    );
    const status = statusOf(String(envelope.status ?? ''));
    if (status === 'sent') return { status };
    return answerOf(await this.settle(providerRef, status));
  }

  async cleanup(operationId: string, options: { retainPdfKey: string | null }): Promise<void> {
    const saved = await this.state.read<OperationRecord>('operations', operationId);
    if (saved === undefined) {
      await this.legacy.cleanup(operationId, options);
      return;
    }
    const envelope = await this.state.read<EnvelopeRecord>('envelopes', saved.envelopeId);
    if (envelope === undefined || envelope.status === 'sent') {
      await this.api('void', 'PUT', `/envelopes/${saved.envelopeId}`, {
        status: 'voided',
        voidedReason: 'Replaced or withdrawn by Aptura',
      }).catch((error: unknown) => {
        // Already completed or voided: nothing left to stop.
        if (!(error instanceof DocuSignError && error.status === 400)) throw error;
      });
    }
    if (envelope?.signedPdfKey !== undefined && envelope.signedPdfKey !== options.retainPdfKey) {
      await this.blob.delete(envelope.signedPdfKey);
    }
    await this.state.remove('envelopes', saved.envelopeId);
    await this.state.remove('operations', operationId);
  }

  /**
   * Connect (JSON, SIM). Checks the HMAC over the raw bytes and the replay
   * window, then records the first final answer. Safe to deliver twice.
   */
  async receiveWebhook(rawBody: Buffer, headers: WebhookHeaders): Promise<WebhookResult> {
    if (!verifyDocuSignSignature(rawBody, headers, this.settings.hmacKey)) {
      return { ok: false, reason: 'bad_signature' };
    }
    let event: {
      event?: unknown;
      generatedDateTime?: unknown;
      data?: { accountId?: unknown; envelopeId?: unknown };
    };
    try {
      event = JSON.parse(rawBody.toString('utf8')) as typeof event;
    } catch {
      return { ok: false, reason: 'bad_body' };
    }
    const envelopeId = event.data?.envelopeId;
    const generated = Date.parse(String(event.generatedDateTime ?? ''));
    if (
      typeof envelopeId !== 'string' ||
      !ENVELOPE_ID.test(envelopeId) ||
      typeof event.event !== 'string' ||
      String(event.data?.accountId ?? '').toLowerCase() !== this.settings.accountId.toLowerCase()
    ) {
      return { ok: false, reason: 'bad_body' };
    }
    if (!Number.isFinite(generated)) return { ok: false, reason: 'bad_body' };
    if (Math.abs(this.now().getTime() - generated) > DOCUSIGN_REPLAY_WINDOW_MS) {
      return { ok: false, reason: 'stale' };
    }
    const status = statusOfEvent(event.event);
    // Only envelopes we created have a record. Others, and events we don't use, are acknowledged.
    const saved = await this.state.read<EnvelopeRecord>('envelopes', envelopeId);
    if (status === undefined || saved === undefined) return { ok: true, duplicate: false };
    if (saved.status !== 'sent') return { ok: true, duplicate: true };
    await this.settle(envelopeId, status);
    return { ok: true, duplicate: false };
  }

  /** Records a final answer, storing the completed PDF first. The first final answer wins. */
  private async settle(envelopeId: string, status: 'signed' | 'declined'): Promise<EnvelopeRecord> {
    const saved = await this.state.read<EnvelopeRecord>('envelopes', envelopeId);
    if (saved !== undefined && saved.status !== 'sent') return saved;
    const record: EnvelopeRecord = { status, updatedAt: this.now().toISOString() };
    if (status === 'signed') {
      const pdf = await this.download(envelopeId);
      // One key per envelope, so a repeat delivery overwrites the same bytes.
      record.signedPdfKey = `document/contracts/docusign-${envelopeId.toLowerCase()}.pdf`;
      await this.blob.put(record.signedPdfKey, pdf, 'application/pdf');
    }
    await this.state.write('envelopes', envelopeId, record);
    return record;
  }

  private async download(envelopeId: string): Promise<Uint8Array> {
    const response = await this.send(
      'document',
      'GET',
      `/envelopes/${envelopeId}/documents/combined`,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength < 5 || bytes.byteLength > MAX_PDF_BYTES) {
      throw new DocuSignError('document', 502);
    }
    if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
      throw new DocuSignError('document', 502);
    }
    return bytes;
  }

  private async api<T>(
    step: DocuSignError['step'],
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.send(step, method, path, body);
    return (await response.json()) as T;
  }

  private async send(
    step: DocuSignError['step'],
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const token = await this.accessToken();
    const url = `${this.settings.baseUri}/restapi/v2.1/accounts/${this.settings.accountId}${path}`;
    const response = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: step === 'document' ? 'application/pdf' : 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status === 401) this.token = undefined;
      throw new DocuSignError(step, response.status);
    }
    return response;
  }

  /** JWT grant (RS256), cached until a minute before it expires. */
  private async accessToken(): Promise<string> {
    const nowMs = this.now().getTime();
    if (this.token !== undefined && this.token.until > nowMs) return this.token.value;
    const assertion = docuSignJwt(this.settings, Math.floor(nowMs / 1000));
    const response = await this.fetch(`https://${DOCUSIGN_SANDBOX_AUTH_HOST}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new DocuSignError('token', response.status);
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string') throw new DocuSignError('token', 502);
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    this.token = { value: body.access_token, until: nowMs + Math.max(0, seconds - 60) * 1000 };
    return body.access_token;
  }
}

/** The signed JWT assertion for DocuSign's JWT grant. */
export function docuSignJwt(settings: DocuSignSettings, issuedAt: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: settings.integrationKey,
    sub: settings.userId,
    aud: DOCUSIGN_SANDBOX_AUTH_HOST,
    iat: issuedAt,
    exp: issuedAt + 3600,
    scope: 'signature impersonation',
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(settings.privateKey);
  return `${unsigned}.${signature.toString('base64url')}`;
}

/**
 * DocuSign Connect HMAC: base64 HMAC-SHA256 of the raw body, in
 * `X-DocuSign-Signature-1` (and `-2`... while keys rotate). Any match passes.
 */
export function verifyDocuSignSignature(
  rawBody: Buffer,
  headers: WebhookHeaders,
  hmacKey: string,
): boolean {
  const expected = createHmac('sha256', hmacKey).update(rawBody).digest('base64');
  for (let i = 1; i <= 10; i++) {
    const given = headerValue(headers, `x-docusign-signature-${i}`);
    if (given !== undefined && sameSignature(given.trim(), expected)) return true;
  }
  return false;
}

function statusOf(status: string): 'sent' | 'signed' | 'declined' {
  if (status === 'completed') return 'signed';
  if (status === 'declined' || status === 'voided') return 'declined';
  return 'sent';
}

function statusOfEvent(event: string): 'signed' | 'declined' | undefined {
  if (event === 'envelope-completed') return 'signed';
  if (event === 'envelope-declined' || event === 'recipient-declined') return 'declined';
  if (event === 'envelope-voided') return 'declined';
  return undefined;
}

function answerOf(record: EnvelopeRecord): {
  status: 'sent' | 'signed' | 'declined';
  signedPdfKey?: string;
} {
  return record.signedPdfKey === undefined
    ? { status: record.status }
    : { status: record.status, signedPdfKey: record.signedPdfKey };
}

function stripTags(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}
