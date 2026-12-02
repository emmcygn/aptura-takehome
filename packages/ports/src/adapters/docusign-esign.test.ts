import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ProviderRequestIdReusedError } from '../identity.js';
import {
  DOCUSIGN_REPLAY_WINDOW_MS,
  DocuSignESign,
  docuSignJwt,
  docuSignSettings,
  verifyDocuSignSignature,
} from './docusign-esign.js';
import { FakeESign } from './fake-esign.js';
import { MemoryBlobStore } from './memory-blob.js';

// Made up for these tests. No request leaves the process: fetch is mocked.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ACCOUNT = '0b7c6a52-0000-4000-8000-000000000001';
const USER = '0b7c6a52-0000-4000-8000-000000000002';
const ENVELOPE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const HMAC_KEY = 'test-hmac-key';
const NOW = new Date('2026-12-02T12:00:00.000Z');
const OPERATION = '11431ac3-be04-4e89-bb61-21124e46b3a5';

const env = {
  DOCUSIGN_INTEGRATION_KEY: 'ik-test',
  DOCUSIGN_USER_ID: USER,
  DOCUSIGN_ACCOUNT_ID: ACCOUNT,
  DOCUSIGN_PRIVATE_KEY: PEM,
  DOCUSIGN_BASE_URI: 'https://demo.docusign.net',
  DOCUSIGN_HMAC_KEY: HMAC_KEY,
};

const input = {
  operationId: OPERATION,
  contractId: 'contract-1',
  html: '<p>MSA</p>',
  contractText: 'Master services agreement. The Expert agrees to the terms.',
  signer: { name: 'Ada Lovelace', email: 'ada@example.test' },
  returnUrl: 'http://localhost:5173/apply?step=contract',
};

const PDF = new TextEncoder().encode('%PDF-1.7\n% completed by DocuSign\n');

type Call = { url: string; method: string; body: string | undefined };

function make() {
  const checked = docuSignSettings(env);
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  const calls: Call[] = [];
  let envelopeStatus = 'sent';
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? 'GET';
    calls.push({ url: href, method, body: typeof init?.body === 'string' ? init.body : undefined });
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    if (href === 'https://account-d.docusign.com/oauth/token') {
      return json({ access_token: 'token-1', expires_in: 3600 });
    }
    const base = `https://demo.docusign.net/restapi/v2.1/accounts/${ACCOUNT}`;
    if (href === `${base}/envelopes` && method === 'POST') return json({ envelopeId: ENVELOPE });
    if (href === `${base}/envelopes/${ENVELOPE}/views/recipient`) {
      return json({ url: 'https://demo.docusign.net/Signing/StartInSession.aspx?t=1' });
    }
    if (href === `${base}/envelopes/${ENVELOPE}` && method === 'GET') {
      return json({ status: envelopeStatus });
    }
    if (href === `${base}/envelopes/${ENVELOPE}` && method === 'PUT') return json({});
    if (href === `${base}/envelopes/${ENVELOPE}/documents/combined`) return new Response(PDF);
    return new Response('{}', { status: 404 });
  });
  const blob = new MemoryBlobStore();
  const legacy = new FakeESign({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
    blob,
  });
  const esign = new DocuSignESign({
    settings: checked.settings,
    blob,
    expertAppUrl: 'http://localhost:5173',
    legacy,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => NOW,
  });
  return {
    esign,
    blob,
    calls,
    fetch,
    legacy,
    complete: () => {
      envelopeStatus = 'completed';
    },
  };
}

function connect(event: string, generated = NOW, account = ACCOUNT) {
  const body = Buffer.from(
    JSON.stringify({
      event,
      apiVersion: 'v2.1',
      generatedDateTime: generated.toISOString(),
      data: { accountId: account, envelopeId: ENVELOPE },
    }),
  );
  const signature = createHmac('sha256', HMAC_KEY).update(body).digest('base64');
  return { body, headers: { 'x-docusign-signature-1': signature } };
}

describe('docuSignSettings', () => {
  it('accepts a full sandbox configuration', () => {
    expect(docuSignSettings(env).ok).toBe(true);
  });

  it('names missing and invalid settings, never their values', () => {
    const checked = docuSignSettings({
      ...env,
      DOCUSIGN_HMAC_KEY: undefined,
      DOCUSIGN_PRIVATE_KEY: 'not-a-key',
      DOCUSIGN_BASE_URI: 'https://www.docusign.net',
    });
    expect(checked).toEqual({
      ok: false,
      problems: [
        'DOCUSIGN_HMAC_KEY missing',
        'DOCUSIGN_BASE_URI is not the sandbox',
        'DOCUSIGN_PRIVATE_KEY is not an RSA private key',
      ],
    });
    expect(JSON.stringify(checked)).not.toContain('not-a-key');
  });
});

describe('DocuSignESign', () => {
  it('signs a JWT grant assertion with the RSA key', () => {
    const checked = docuSignSettings(env);
    if (!checked.ok) throw new Error('settings');
    const jwt = docuSignJwt(checked.settings, 1_000);
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toMatchObject({
      iss: 'ik-test',
      sub: USER,
      aud: 'account-d.docusign.com',
      iat: 1_000,
      exp: 4_600,
      scope: 'signature impersonation',
    });
    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature!, 'base64url'));
    expect(valid).toBe(true);
  });

  it('creates an envelope from the agreement PDF and an embedded signing view', async () => {
    const { esign, calls } = make();
    const result = await esign.createEnvelope(input);
    expect(result).toEqual({
      providerRef: ENVELOPE,
      signUrl: 'https://demo.docusign.net/Signing/StartInSession.aspx?t=1',
    });
    const create = calls.find((c) => c.url.endsWith('/envelopes') && c.method === 'POST');
    const body = JSON.parse(create!.body!) as {
      status: string;
      documents: { documentBase64: string; fileExtension: string }[];
      recipients: { signers: { clientUserId: string; email: string }[] };
    };
    expect(body.status).toBe('sent');
    expect(body.documents[0]!.fileExtension).toBe('pdf');
    expect(Buffer.from(body.documents[0]!.documentBase64, 'base64').subarray(0, 5).toString()).toBe(
      '%PDF-',
    );
    // clientUserId makes it embedded: DocuSign sends no email of its own.
    expect(body.recipients.signers[0]).toMatchObject({
      clientUserId: OPERATION,
      email: 'ada@example.test',
    });
    const view = calls.find((c) => c.url.endsWith('/views/recipient'));
    expect(JSON.parse(view!.body!)).toMatchObject({
      returnUrl: input.returnUrl,
      clientUserId: OPERATION,
      authenticationMethod: 'none',
    });
    expect(await esign.getStatus(ENVELOPE)).toEqual({ status: 'sent' });
  });

  it('reuses the envelope for a repeated operation and refuses different inputs', async () => {
    const { esign, calls } = make();
    await esign.createEnvelope(input);
    await esign.createEnvelope(input);
    expect(calls.filter((c) => c.url.endsWith('/envelopes') && c.method === 'POST')).toHaveLength(
      1,
    );
    expect(calls.filter((c) => c.url.endsWith('/views/recipient'))).toHaveLength(2);
    await expect(esign.createEnvelope({ ...input, contractId: 'contract-2' })).rejects.toThrow(
      ProviderRequestIdReusedError,
    );
  });

  it('refuses a return URL off the expert site', async () => {
    const { esign, fetch } = make();
    await expect(
      esign.createEnvelope({ ...input, returnUrl: 'https://evil.example/' }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('marks the envelope signed from a Connect webhook and stores the completed PDF', async () => {
    const { esign, blob } = make();
    await esign.createEnvelope(input);
    const { body, headers } = connect('envelope-completed');
    expect(await esign.receiveWebhook(body, headers)).toEqual({ ok: true, duplicate: false });
    const key = `document/contracts/docusign-${ENVELOPE}.pdf`;
    expect(await esign.getStatus(ENVELOPE)).toEqual({ status: 'signed', signedPdfKey: key });
    expect(Buffer.from(await blob.get(key)).toString()).toBe(Buffer.from(PDF).toString());
    // The same delivery again changes nothing.
    expect(await esign.receiveWebhook(body, headers)).toEqual({ ok: true, duplicate: true });
  });

  it('refuses a webhook with a wrong HMAC, no HMAC, or outside the replay window', async () => {
    const { esign } = make();
    await esign.createEnvelope(input);
    const { body } = connect('envelope-completed');
    expect(await esign.receiveWebhook(body, { 'x-docusign-signature-1': 'AAAA' })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(await esign.receiveWebhook(body, {})).toEqual({ ok: false, reason: 'bad_signature' });
    const tampered = Buffer.from(body.toString().replace('completed', 'declined'));
    expect(await esign.receiveWebhook(tampered, connect('envelope-completed').headers)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    const old = connect(
      'envelope-completed',
      new Date(NOW.getTime() - DOCUSIGN_REPLAY_WINDOW_MS - 1),
    );
    expect(await esign.receiveWebhook(old.body, old.headers)).toEqual({
      ok: false,
      reason: 'stale',
    });
    const other = connect('envelope-completed', NOW, '0b7c6a52-0000-4000-8000-00000000000f');
    expect(await esign.receiveWebhook(other.body, other.headers)).toEqual({
      ok: false,
      reason: 'bad_body',
    });
    expect(await esign.getStatus(ENVELOPE)).toEqual({ status: 'sent' });
  });

  it('accepts the second signature header while keys rotate', () => {
    const body = Buffer.from('{}');
    const good = createHmac('sha256', HMAC_KEY).update(body).digest('base64');
    expect(
      verifyDocuSignSignature(
        body,
        { 'x-docusign-signature-1': 'old', 'x-docusign-signature-2': good },
        HMAC_KEY,
      ),
    ).toBe(true);
  });

  it('asks DocuSign when no webhook arrived, then stores the PDF', async () => {
    const { esign, complete } = make();
    await esign.createEnvelope(input);
    expect(await esign.getStatus(ENVELOPE)).toEqual({ status: 'sent' });
    complete();
    expect(await esign.getStatus(ENVELOPE)).toEqual({
      status: 'signed',
      signedPdfKey: `document/contracts/docusign-${ENVELOPE}.pdf`,
    });
  });

  it('voids an unsigned envelope on cleanup', async () => {
    const { esign, calls } = make();
    await esign.createEnvelope(input);
    await esign.cleanup(OPERATION, { retainPdfKey: null });
    const voided = calls.find((c) => c.method === 'PUT');
    expect(JSON.parse(voided!.body!)).toMatchObject({ status: 'voided' });
  });

  it('sends references made by the fake before the keys were set to the fake', async () => {
    const { esign, legacy } = make();
    const made = await legacy.createEnvelope(input);
    expect(await esign.getStatus(made.providerRef)).toEqual({ status: 'sent' });
  });
});
