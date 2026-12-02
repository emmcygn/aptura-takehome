import { describe, expect, it, vi } from 'vitest';
import type { EmailMessage } from '../email.js';
import { testEnv } from '../test-env.js';
import { createEmailPort, maskAddress, RedirectEmail, redirectMessage } from './redirect-email.js';
import { MemoryEmail } from './memory-email.js';
import { RESEND_API_URL, ResendEmail } from './resend-email.js';
import { SmtpEmail } from './smtp-email.js';

const KEY = 're_test_' + 'k'.repeat(24);
const env = testEnv({
  EMAIL_FROM: 'Aptura demo <onboarding@resend.dev>',
  EMAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: KEY,
  EMAIL_REDIRECT_TO: 'owner@example.com',
});

const message: EmailMessage = {
  to: 'Lena Ortiz <lena.ortiz@example.com>',
  subject: 'A project that fits your work',
  text: 'Hello Lena',
  html: '<p>Hello Lena</p>',
  headers: {
    'List-Unsubscribe': '<https://example.test/u/1>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    'X-Aptura-Template': 'outreach.first_touch',
  },
  idempotencyKey: 'email-0001',
};

function stub(respond: () => Promise<Response> | Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(respond());
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const networkError = (code: string) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

describe('Resend adapter (fetch stubbed)', () => {
  it('posts one JSON request with the key, idempotency key and headers, and returns the ID', async () => {
    const { fetch, calls } = stub(() => json(200, { id: '4ef9a417-02e9-4d39-ad75-9611e0fcc33c' }));
    const result = await new ResendEmail(env, { fetch }).send(message);
    expect(result).toEqual({
      status: 'accepted',
      providerId: '4ef9a417-02e9-4d39-ad75-9611e0fcc33c',
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe(RESEND_API_URL);
    expect(call?.init.method).toBe('POST');
    const headers = call?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${KEY}`);
    expect(headers['Idempotency-Key']).toBe('email-0001');
    expect(JSON.parse(String(call?.init.body))).toEqual({
      from: '"Aptura demo" <onboarding@resend.dev>',
      to: ['lena.ortiz@example.com'],
      subject: message.subject,
      html: message.html,
      text: message.text,
      headers: message.headers,
    });
  });

  it.each([
    [400, false, 'provider_rejected'],
    [401, false, 'provider_rejected'],
    [403, false, 'provider_rejected'],
    [409, false, 'provider_rejected'],
    [422, false, 'provider_rejected'],
    [429, true, 'rate_limited'],
    [500, true, 'provider_error'],
    [503, true, 'provider_error'],
  ])('maps HTTP %i to not accepted (retryable %s)', async (status, retryable, reason) => {
    const { fetch } = stub(() => json(status, { message: `echoes ${message.to}` }));
    expect(await new ResendEmail(env, { fetch }).send(message)).toEqual({
      status: 'not_accepted',
      retryable,
      reason,
    });
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'])(
    'treats %s as never sent, so it may retry',
    async (code) => {
      const fetch = vi.fn(() =>
        Promise.reject(networkError(code)),
      ) as unknown as typeof globalThis.fetch;
      expect(await new ResendEmail(env, { fetch }).send(message)).toEqual({
        status: 'not_accepted',
        retryable: true,
        reason: 'connection_failed',
      });
    },
  );

  it('treats a timeout after the request started as unknown, never retryable', async () => {
    const fetch = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof globalThis.fetch;
    expect(await new ResendEmail(env, { fetch, timeoutMs: 20 }).send(message)).toEqual({
      status: 'unknown',
      retryable: false,
      reason: 'timeout',
    });
  });

  it('treats a dropped connection mid-request as unknown', async () => {
    const fetch = vi.fn(() =>
      Promise.reject(networkError('UND_ERR_SOCKET')),
    ) as unknown as typeof globalThis.fetch;
    expect(await new ResendEmail(env, { fetch }).send(message)).toEqual({
      status: 'unknown',
      retryable: false,
      reason: 'connection_failed',
    });
  });

  it('refuses an invalid message or header without calling Resend', async () => {
    const { fetch, calls } = stub(() => json(200, { id: 'x' }));
    const resend = new ResendEmail(env, { fetch });
    for (const bad of [
      { ...message, to: 'not an address' },
      { ...message, headers: { 'X-Bad': 'line\r\nBcc: a@example.com' } },
      { ...message, headers: { Bcc: 'a@example.com' } },
      { ...message, idempotencyKey: 'has space' },
    ]) {
      expect(await resend.send(bad)).toMatchObject({ status: 'not_accepted', retryable: false });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses to start without a key, and never names the key in the error', () => {
    expect(() => new ResendEmail({ ...env, RESEND_API_KEY: undefined })).toThrow(/RESEND_API_KEY/);
    expect(() => new ResendEmail({ ...env, RESEND_API_KEY: 'short' })).toThrow(
      /^RESEND_API_KEY is missing or malformed$/,
    );
  });
});

describe('safety redirect', () => {
  it('masks an address to its first letter and domain', () => {
    expect(maskAddress('lena.ortiz@example.com')).toBe('l***@example.com');
    expect(maskAddress('broken')).toBe('***');
  });

  it('sends to the redirect inbox, showing the original recipient in subject and body', () => {
    const redirected = redirectMessage(message, 'owner@example.com');
    expect(redirected.to).toBe('owner@example.com');
    expect(redirected.subject).toBe('[to: l***@example.com] A project that fits your work');
    expect(redirected.text).toMatch(
      /^Demo redirect: this email was addressed to l\*\*\*@example\.com\./,
    );
    expect(redirected.text.endsWith('Hello Lena')).toBe(true);
    expect(redirected.html).toContain('addressed to l***@example.com');
    expect(redirected.html.endsWith('<p>Hello Lena</p>')).toBe(true);
    for (const part of [redirected.subject, redirected.text, redirected.html]) {
      expect(part).not.toContain('lena.ortiz@');
    }
    // An unsubscribe click must not act for the real recipient.
    expect(redirected.headers).toEqual({ 'X-Aptura-Template': 'outreach.first_touch' });
    expect(redirected.idempotencyKey).toBe('email-0001');
  });

  it('redirects every message, whoever it is for', async () => {
    const inner = new MemoryEmail();
    const port = new RedirectEmail(inner, 'owner@example.com');
    for (const to of ['a@example.com', 'Someone <b@example.org>', 'owner@example.com']) {
      await port.send({ ...message, to });
    }
    expect(inner.sent.map((sent) => sent.to)).toEqual([
      'owner@example.com',
      'owner@example.com',
      'owner@example.com',
    ]);
  });

  it('Resend refuses to start without the redirect inbox', () => {
    expect(() => createEmailPort({ ...env, EMAIL_REDIRECT_TO: undefined })).toThrow(
      /EMAIL_REDIRECT_TO is required/,
    );
  });

  it('Resend always sends through the redirect', async () => {
    const { fetch, calls } = stub(() => json(200, { id: 'abc' }));
    const port = createEmailPort(env, { fetch });
    expect(port).toBeInstanceOf(RedirectEmail);
    await port.send(message);
    const body = JSON.parse(String(calls[0]?.init.body)) as { to: string[]; subject: string };
    expect(body.to).toEqual(['owner@example.com']);
    expect(body.subject.startsWith('[to: l***@example.com] ')).toBe(true);
  });

  it('SMTP stays unredirected by default, and is redirected when an inbox is set', () => {
    const smtp = testEnv();
    expect(createEmailPort(smtp)).toBeInstanceOf(SmtpEmail);
    expect(createEmailPort({ ...smtp, EMAIL_REDIRECT_TO: 'owner@example.com' })).toBeInstanceOf(
      RedirectEmail,
    );
  });
});
