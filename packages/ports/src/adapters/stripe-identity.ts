import { createHmac } from 'node:crypto';
import type { Env } from '@aptura/config';
import type { BlobStore } from '../blob.js';
import { ProviderRequestIdReusedError, type IdentityPort } from '../identity.js';
import { safeReturnUrl } from './fake-state.js';
import {
  headerValue,
  ProviderStateStore,
  sameSignature,
  type WebhookHeaders,
  type WebhookReceiver,
  type WebhookResult,
} from './provider-state.js';

export const STRIPE_API = 'https://api.stripe.com/v1';
/** Stripe's default webhook tolerance: a signed event older (or newer) than this is a replay. */
export const STRIPE_REPLAY_WINDOW_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 15_000;
const SESSION_ID = /^vs_[A-Za-z0-9]{1,128}$/;
const EVENT_ID = /^evt_[A-Za-z0-9]{1,128}$/;
/** The only check we ask for: a photo ID with a matching selfie. */
const CHECK_TYPE = 'document';

export interface StripeIdentitySettings {
  secretKey: string;
  webhookSecret: string;
}

type StripeEnv = Pick<Env, 'STRIPE_SECRET_KEY' | 'STRIPE_WEBHOOK_SECRET'>;

/** The checked settings, or the names of the ones missing or invalid. Test-mode keys only. */
export function stripeIdentitySettings(
  env: StripeEnv,
): { ok: true; settings: StripeIdentitySettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] as const) {
    if (env[name] === undefined) problems.push(`${name} missing`);
  }
  const key = env.STRIPE_SECRET_KEY;
  if (key !== undefined && !/^(sk|rk)_test_[A-Za-z0-9]+$/.test(key)) {
    problems.push(
      /^(sk|rk)_live_/.test(key)
        ? 'STRIPE_SECRET_KEY is a live key; only test mode is allowed'
        : 'STRIPE_SECRET_KEY is not a test-mode secret key',
    );
  }
  if (env.STRIPE_WEBHOOK_SECRET !== undefined && !env.STRIPE_WEBHOOK_SECRET.startsWith('whsec_')) {
    problems.push('STRIPE_WEBHOOK_SECRET is not a webhook signing secret');
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    settings: { secretKey: key!, webhookSecret: env.STRIPE_WEBHOOK_SECRET! },
  };
}

type Status = 'pending' | 'approved' | 'rejected';

interface OperationRecord {
  sessionId: string;
  expertId: string;
  returnUrl: string;
}

/** All we keep: no images, documents, names or extracted fields. */
interface SessionRecord {
  status: Status;
  checkType: typeof CHECK_TYPE;
  providerStatus: string;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
}

interface StripeSession {
  id?: unknown;
  status?: unknown;
  url?: unknown;
  livemode?: unknown;
  last_error?: { code?: unknown } | null;
}

export class StripeIdentityError extends Error {
  constructor(
    readonly step: 'create' | 'retrieve' | 'cancel',
    readonly status: number,
  ) {
    // The step and HTTP status only: never Stripe's response body.
    super(`Stripe Identity ${step} failed (${status})`);
    this.name = 'StripeIdentityError';
  }
}

export interface StripeIdentityOptions {
  settings: StripeIdentitySettings;
  blob: BlobStore;
  expertAppUrl: string;
  /** Checks started by the fake before the keys were set. */
  legacy: IdentityPort;
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * Stripe Identity in test mode. One VerificationSession per operation, with
 * `metadata.expertId`. The expert goes through Stripe's hosted flow and comes
 * back to `returnUrl`. A signed `identity.verification_session.*` webhook
 * records the answer; `getResult` asks Stripe when none has arrived.
 */
export class StripeIdentity implements IdentityPort, WebhookReceiver {
  private readonly settings: StripeIdentitySettings;
  private readonly expertAppUrl: string;
  private readonly legacy: IdentityPort;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;
  private readonly state: ProviderStateStore;

  constructor(opts: StripeIdentityOptions) {
    this.settings = opts.settings;
    this.expertAppUrl = opts.expertAppUrl.replace(/\/+$/, '');
    this.legacy = opts.legacy;
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? (() => new Date());
    this.state = new ProviderStateStore(opts.blob, 'stripe-identity');
  }

  async createSession(a: {
    operationId: string;
    expertId: string;
    returnUrl: string;
  }): Promise<{ providerRef: string; url: string }> {
    const returnUrl = safeReturnUrl(a.returnUrl, this.expertAppUrl);
    const saved = await this.state.read<OperationRecord>('operations', a.operationId);
    if (saved !== undefined) {
      if (saved.expertId !== a.expertId || saved.returnUrl !== returnUrl) {
        throw new ProviderRequestIdReusedError();
      }
      // Stripe keeps a link while the session still needs input.
      const session = await this.api<StripeSession>(
        'retrieve',
        'GET',
        `/identity/verification_sessions/${saved.sessionId}`,
      );
      if (typeof session.url === 'string' && session.url.startsWith('https://')) {
        return { providerRef: saved.sessionId, url: session.url };
      }
      throw new StripeIdentityError('retrieve', 409);
    }
    const form = new URLSearchParams({
      type: CHECK_TYPE,
      'options[document][require_matching_selfie]': 'true',
      'metadata[expertId]': a.expertId,
      'metadata[operationId]': a.operationId,
      return_url: returnUrl,
    });
    const created = await this.api<StripeSession>(
      'create',
      'POST',
      '/identity/verification_sessions',
      form,
      // Stripe returns the same session for a retried create with this key.
      `aptura-idv-${a.operationId}`,
    );
    if (
      typeof created.id !== 'string' ||
      !SESSION_ID.test(created.id) ||
      typeof created.url !== 'string' ||
      !created.url.startsWith('https://') ||
      created.livemode === true
    ) {
      throw new StripeIdentityError('create', 502);
    }
    const at = this.now().toISOString();
    await this.state.write('operations', a.operationId, {
      sessionId: created.id,
      expertId: a.expertId,
      returnUrl,
    } satisfies OperationRecord);
    await this.state.write('sessions', created.id, {
      status: 'pending',
      checkType: CHECK_TYPE,
      providerStatus: wordOf(created.status),
      createdAt: at,
      updatedAt: at,
    } satisfies SessionRecord);
    return { providerRef: created.id, url: created.url };
  }

  async getResult(providerRef: string): Promise<{ status: Status; reason?: string }> {
    if (!SESSION_ID.test(providerRef)) return this.legacy.getResult(providerRef);
    const saved = await this.state.read<SessionRecord>('sessions', providerRef);
    if (saved !== undefined && saved.status !== 'pending') return resultOf(saved);
    const session = await this.api<StripeSession>(
      'retrieve',
      'GET',
      `/identity/verification_sessions/${providerRef}`,
    );
    return resultOf(await this.record(providerRef, session, saved));
  }

  async cleanup(operationId: string): Promise<void> {
    const saved = await this.state.read<OperationRecord>('operations', operationId);
    if (saved === undefined) {
      await this.legacy.cleanup(operationId);
      return;
    }
    const session = await this.state.read<SessionRecord>('sessions', saved.sessionId);
    if (session === undefined || session.status === 'pending') {
      await this.api(
        'cancel',
        'POST',
        `/identity/verification_sessions/${saved.sessionId}/cancel`,
        new URLSearchParams(),
      ).catch((error: unknown) => {
        // Already verified or canceled: nothing left to stop.
        if (!(error instanceof StripeIdentityError && error.status === 400)) throw error;
      });
    }
    await this.state.remove('sessions', saved.sessionId);
    await this.state.remove('operations', operationId);
  }

  /**
   * `Stripe-Signature: t=<unix seconds>,v1=<hex>`; HMAC-SHA256 over
   * `<t>.<raw body>` with the endpoint's `whsec_` secret. Several `v1` values
   * appear while a secret rolls. Live-mode events are refused.
   */
  async receiveWebhook(rawBody: Buffer, headers: WebhookHeaders): Promise<WebhookResult> {
    const check = verifyStripeSignature(
      rawBody,
      headerValue(headers, 'stripe-signature'),
      this.settings.webhookSecret,
      this.now(),
    );
    if (check !== 'ok') return { ok: false, reason: check };
    let event: {
      id?: unknown;
      type?: unknown;
      livemode?: unknown;
      data?: { object?: StripeSession & { object?: unknown } };
    };
    try {
      event = JSON.parse(rawBody.toString('utf8')) as typeof event;
    } catch {
      return { ok: false, reason: 'bad_body' };
    }
    if (
      typeof event.id !== 'string' ||
      !EVENT_ID.test(event.id) ||
      typeof event.type !== 'string' ||
      event.livemode !== false
    ) {
      return { ok: false, reason: 'bad_body' };
    }
    if (!event.type.startsWith('identity.verification_session.')) {
      return { ok: true, duplicate: false };
    }
    const session = event.data?.object;
    if (typeof session?.id !== 'string' || !SESSION_ID.test(session.id)) {
      return { ok: false, reason: 'bad_body' };
    }
    if ((await this.state.read('events', event.id)) !== undefined) {
      return { ok: true, duplicate: true };
    }
    const saved = await this.state.read<SessionRecord>('sessions', session.id);
    // Only sessions we started have a record.
    if (saved !== undefined) await this.record(session.id, session, saved);
    await this.state.write('events', event.id, { at: this.now().toISOString() });
    return { ok: true, duplicate: false };
  }

  /** Saves the provider's status. The first decision wins. */
  private async record(
    sessionId: string,
    session: StripeSession,
    saved: SessionRecord | undefined,
  ): Promise<SessionRecord> {
    if (saved !== undefined && saved.status !== 'pending') return saved;
    const at = this.now().toISOString();
    const status = statusOf(session);
    const next: SessionRecord = {
      status,
      checkType: CHECK_TYPE,
      providerStatus: wordOf(session.status),
      createdAt: saved?.createdAt ?? at,
      updatedAt: at,
      ...(status === 'pending' ? {} : { decidedAt: at }),
    };
    await this.state.write('sessions', sessionId, next);
    return next;
  }

  private async api<T>(
    step: StripeIdentityError['step'],
    method: string,
    path: string,
    form?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<T> {
    const response = await this.fetch(`${STRIPE_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.settings.secretKey}`,
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
        ...(form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      ...(form === undefined ? {} : { body: form.toString() }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new StripeIdentityError(step, response.status);
    return (await response.json()) as T;
  }
}

export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  now: Date,
): 'ok' | 'bad_signature' | 'stale' {
  if (header === undefined) return 'bad_signature';
  const parts = header.split(',').map((part) => part.trim().split('=', 2) as [string, string?]);
  const t = parts.find(([key]) => key === 't')?.[1];
  const given = parts.filter(([key]) => key === 'v1').map(([, value]) => value ?? '');
  if (t === undefined || !/^\d{1,12}$/.test(t) || given.length === 0) return 'bad_signature';
  const expected = createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
  if (!given.some((value) => sameSignature(value, expected))) return 'bad_signature';
  if (Math.abs(now.getTime() - Number(t) * 1000) > STRIPE_REPLAY_WINDOW_MS) return 'stale';
  return 'ok';
}

/**
 * `verified` passes. `canceled`, or `requires_input` after a failed attempt
 * (`last_error` set), fails. Anything else is still in progress.
 */
function statusOf(session: StripeSession): Status {
  if (session.status === 'verified') return 'approved';
  if (session.status === 'canceled') return 'rejected';
  if (session.status === 'requires_input' && session.last_error != null) return 'rejected';
  return 'pending';
}

function wordOf(value: unknown): string {
  return typeof value === 'string' && /^[a-z_]{1,40}$/.test(value) ? value : 'unknown';
}

function resultOf(record: SessionRecord): { status: Status; reason?: string } {
  return record.status === 'rejected'
    ? { status: 'rejected', reason: 'provider_declined' }
    : { status: record.status };
}
