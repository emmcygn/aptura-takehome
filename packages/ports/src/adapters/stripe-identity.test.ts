import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ProviderRequestIdReusedError } from '../identity.js';
import { FakeIdentity } from './fake-identity.js';
import { MemoryBlobStore } from './memory-blob.js';
import { PROVIDER_STATE_PREFIX } from './provider-state.js';
import {
  STRIPE_REPLAY_WINDOW_MS,
  StripeIdentity,
  stripeIdentitySettings,
  verifyStripeSignature,
} from './stripe-identity.js';

// Made up for these tests. No request leaves the process: fetch is mocked.
const env = { STRIPE_SECRET_KEY: 'sk_test_abc123', STRIPE_WEBHOOK_SECRET: 'whsec_test123' };
const NOW = new Date('2026-12-02T12:00:00.000Z');
const SESSION = 'vs_1Test';
const OPERATION = '11431ac3-be04-4e89-bb61-21124e46b3a5';
const EXPERT = '22222222-2222-4222-8222-222222222222';
const FLOW = 'https://verify.stripe.com/start/test_abc';
const session = {
  operationId: OPERATION,
  expertId: EXPERT,
  returnUrl: 'http://localhost:5173/apply?step=identity',
};

function make() {
  const checked = stripeIdentitySettings(env);
  if (!checked.ok) throw new Error(checked.problems.join('; '));
  let remote: Record<string, unknown> = { status: 'requires_input', last_error: null };
  const calls: { url: string; method: string; headers: Headers; body?: string }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? 'GET';
    calls.push({
      url: href,
      method,
      headers: new Headers(init?.headers),
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    });
    const json = (value: unknown) => new Response(JSON.stringify(value));
    const base = 'https://api.stripe.com/v1/identity/verification_sessions';
    if (href === base && method === 'POST') {
      return json({ id: SESSION, status: 'requires_input', url: FLOW, livemode: false });
    }
    if (href === `${base}/${SESSION}` && method === 'GET') {
      return json({ id: SESSION, url: FLOW, livemode: false, ...remote });
    }
    if (href === `${base}/${SESSION}/cancel`) return json({ id: SESSION, status: 'canceled' });
    return new Response('{}', { status: 404 });
  });
  const blob = new MemoryBlobStore();
  const legacy = new FakeIdentity({
    env: { NODE_ENV: 'test' },
    expertAppUrl: 'http://localhost:5173',
  });
  const identity = new StripeIdentity({
    settings: checked.settings,
    blob,
    expertAppUrl: 'http://localhost:5173',
    legacy,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => NOW,
  });
  return {
    identity,
    blob,
    calls,
    legacy,
    setRemote: (value: Record<string, unknown>) => {
      remote = value;
    },
  };
}

function webhook(
  type: string,
  object: Record<string, unknown>,
  opts: { id?: string; at?: Date; secret?: string; livemode?: boolean } = {},
) {
  const body = Buffer.from(
    JSON.stringify({
      id: opts.id ?? 'evt_1',
      object: 'event',
      type,
      livemode: opts.livemode ?? false,
      data: {
        object: {
          id: SESSION,
          object: 'identity.verification_session',
          type: 'document',
          metadata: { expertId: EXPERT },
          verified_outputs: { first_name: 'Ada' },
          ...object,
        },
      },
    }),
  );
  const t = Math.floor((opts.at ?? NOW).getTime() / 1000);
  const v1 = createHmac('sha256', opts.secret ?? env.STRIPE_WEBHOOK_SECRET)
    .update(`${t}.`)
    .update(body)
    .digest('hex');
  return { body, headers: { 'stripe-signature': `t=${t},v1=${v1},v0=ignored` } };
}

describe('stripeIdentitySettings', () => {
  it('accepts test-mode keys only and never echoes values', () => {
    expect(stripeIdentitySettings(env).ok).toBe(true);
    const live = stripeIdentitySettings({ ...env, STRIPE_SECRET_KEY: 'sk_live_secretvalue' });
    expect(live).toEqual({
      ok: false,
      problems: ['STRIPE_SECRET_KEY is a live key; only test mode is allowed'],
    });
    expect(JSON.stringify(live)).not.toContain('sk_live_secretvalue');
    expect(stripeIdentitySettings({ ...env, STRIPE_WEBHOOK_SECRET: undefined })).toEqual({
      ok: false,
      problems: ['STRIPE_WEBHOOK_SECRET missing'],
    });
  });
});

describe('StripeIdentity', () => {
  it('creates a VerificationSession with metadata.expertId and returns the hosted flow URL', async () => {
    const { identity, calls } = make();
    expect(await identity.createSession(session)).toEqual({ providerRef: SESSION, url: FLOW });
    const create = calls[0]!;
    expect(create.headers.get('authorization')).toBe('Bearer sk_test_abc123');
    expect(create.headers.get('idempotency-key')).toBe(`aptura-idv-${OPERATION}`);
    const form = new URLSearchParams(create.body);
    expect(form.get('type')).toBe('document');
    expect(form.get('metadata[expertId]')).toBe(EXPERT);
    expect(form.get('return_url')).toBe(session.returnUrl);
    expect(await identity.getResult(SESSION)).toEqual({ status: 'pending' });
  });

  it('reuses the session for a repeated operation, refusing a different expert', async () => {
    const { identity, calls } = make();
    await identity.createSession(session);
    expect((await identity.createSession(session)).providerRef).toBe(SESSION);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    await expect(
      identity.createSession({ ...session, expertId: '33333333-3333-4333-8333-333333333333' }),
    ).rejects.toThrow(ProviderRequestIdReusedError);
  });

  it('refuses a return URL off the expert site before calling Stripe', async () => {
    const { identity, calls } = make();
    await expect(
      identity.createSession({ ...session, returnUrl: 'https://evil.example/' }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('records a verified session from a signed webhook, once', async () => {
    const { identity } = make();
    await identity.createSession(session);
    const { body, headers } = webhook('identity.verification_session.verified', {
      status: 'verified',
    });
    expect(await identity.receiveWebhook(body, headers)).toEqual({ ok: true, duplicate: false });
    expect(await identity.getResult(SESSION)).toEqual({ status: 'approved' });
    expect(await identity.receiveWebhook(body, headers)).toEqual({ ok: true, duplicate: true });
    // The first decision wins, even against a later event.
    const later = webhook(
      'identity.verification_session.canceled',
      { status: 'canceled' },
      { id: 'evt_2' },
    );
    await identity.receiveWebhook(later.body, later.headers);
    expect(await identity.getResult(SESSION)).toEqual({ status: 'approved' });
  });

  it('keeps only status, check type and timestamps', async () => {
    const { identity, blob } = make();
    await identity.createSession(session);
    const { body, headers } = webhook('identity.verification_session.requires_input', {
      status: 'requires_input',
      last_error: { code: 'document_expired' },
    });
    await identity.receiveWebhook(body, headers);
    const saved = JSON.parse(
      Buffer.from(
        await blob.get(`${PROVIDER_STATE_PREFIX}stripe-identity/sessions/${SESSION}.json`),
      ).toString(),
    ) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(
      ['checkType', 'createdAt', 'decidedAt', 'providerStatus', 'status', 'updatedAt'].sort(),
    );
    expect(JSON.stringify(saved)).not.toContain('Ada');
    expect(await identity.getResult(SESSION)).toEqual({
      status: 'rejected',
      reason: 'provider_declined',
    });
  });

  it('refuses a bad signature, a missing header, a stale timestamp and live-mode events', async () => {
    const { identity } = make();
    await identity.createSession(session);
    const verified = { status: 'verified' };
    const type = 'identity.verification_session.verified';
    const wrong = webhook(type, verified, { secret: 'whsec_other' });
    expect(await identity.receiveWebhook(wrong.body, wrong.headers)).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(await identity.receiveWebhook(wrong.body, {})).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    const old = webhook(type, verified, {
      at: new Date(NOW.getTime() - STRIPE_REPLAY_WINDOW_MS - 1_000),
    });
    expect(await identity.receiveWebhook(old.body, old.headers)).toEqual({
      ok: false,
      reason: 'stale',
    });
    const live = webhook(type, verified, { livemode: true });
    expect(await identity.receiveWebhook(live.body, live.headers)).toEqual({
      ok: false,
      reason: 'bad_body',
    });
    expect(await identity.getResult(SESSION)).toEqual({ status: 'pending' });
  });

  it('accepts any v1 signature while the secret rolls', () => {
    const { body, headers } = webhook('identity.verification_session.verified', {});
    const header = headers['stripe-signature'].replace('v1=', 'v1=deadbeef,v1=');
    expect(verifyStripeSignature(body, header, env.STRIPE_WEBHOOK_SECRET, NOW)).toBe('ok');
  });

  it('asks Stripe when no webhook arrived, and cancels an open session on cleanup', async () => {
    const { identity, setRemote, calls } = make();
    await identity.createSession(session);
    expect(await identity.getResult(SESSION)).toEqual({ status: 'pending' });
    await identity.cleanup(OPERATION);
    expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(true);
    const again = make();
    await again.identity.createSession(session);
    again.setRemote({ status: 'verified' });
    expect(await again.identity.getResult(SESSION)).toEqual({ status: 'approved' });
    void setRemote;
  });

  it('sends checks started by the fake to the fake', async () => {
    const { identity, legacy } = make();
    const made = await legacy.createSession(session);
    expect(await identity.getResult(made.providerRef)).toEqual({ status: 'pending' });
  });
});
