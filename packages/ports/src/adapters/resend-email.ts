import type { Env } from '@aptura/config';
import {
  isValidEmailMessage,
  parseEmailMailbox,
  type EmailMessage,
  type EmailPort,
  type EmailSendResult,
} from '../email.js';

export const RESEND_API_URL = 'https://api.resend.com/emails';

type ResendEnv = Pick<Env, 'EMAIL_FROM' | 'RESEND_API_KEY'>;

export interface ResendEmailOptions {
  /** Defaults to the global `fetch`. Tests pass a stub. */
  fetch?: typeof fetch;
  /** The whole request, default 15 seconds. */
  timeoutMs?: number;
}

/**
 * Error codes that mean the request never reached Resend: nothing was sent, so a retry is
 * safe. Any other failure after the request started may have been sent, so it's unknown.
 */
const NOT_SENT = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function errorCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Sends through Resend's REST API with plain `fetch` (no SDK). Never use it without the
 * redirect: `createEmailPort` wraps it in `RedirectEmail`, and config refuses `resend`
 * without `EMAIL_REDIRECT_TO`. The key goes only into the Authorization header.
 *
 * Results follow the `EmailPort` contract:
 * - 2xx: accepted, with Resend's email ID.
 * - 429 and 5xx: not accepted, retryable (the idempotency key makes a retry safe for 24 h).
 * - Any other 4xx: not accepted, not retryable.
 * - The request never left (DNS, refused, TLS): not accepted, retryable.
 * - A timeout or a dropped connection after the request started: unknown. Never resend
 *   automatically; someone checks Resend's dashboard first.
 */
export class ResendEmail implements EmailPort {
  private readonly from: string;
  private readonly key: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(env: ResendEnv, options: ResendEmailOptions = {}) {
    const from = parseEmailMailbox(env.EMAIL_FROM);
    if (!from) throw new Error('Invalid email sender configuration');
    if (env.RESEND_API_KEY === undefined || !/^\S{8,256}$/.test(env.RESEND_API_KEY)) {
      // Names the setting, never its value.
      throw new Error('RESEND_API_KEY is missing or malformed');
    }
    this.from = from.name ? `"${from.name.replace(/["\\]/g, '')}" <${from.address}>` : from.address;
    this.key = env.RESEND_API_KEY;
    this.fetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (!isValidEmailMessage(message)) {
      return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };
    }
    const to = parseEmailMailbox(message.to);
    if (!to) return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'aptura-email/1',
    };
    if (message.idempotencyKey !== undefined) headers['Idempotency-Key'] = message.idempotencyKey;
    const body = JSON.stringify({
      from: this.from,
      to: [to.address],
      subject: message.subject,
      html: message.html,
      text: message.text,
      ...(message.headers === undefined ? {} : { headers: message.headers }),
    });

    let response: Response;
    try {
      response = await this.fetch(RESEND_API_URL, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const code = errorCode(error);
      if (code !== undefined && NOT_SENT.has(code)) {
        return { status: 'not_accepted', retryable: true, reason: 'connection_failed' };
      }
      const timedOut =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      return {
        status: 'unknown',
        retryable: false,
        reason: timedOut ? 'timeout' : 'connection_failed',
      };
    }

    if (response.ok) {
      const id = await response
        .json()
        .then((value: unknown) => (value as { id?: unknown } | null)?.id)
        .catch(() => undefined);
      return typeof id === 'string' && /^[\w-]{1,128}$/.test(id)
        ? { status: 'accepted', providerId: id }
        : { status: 'accepted' };
    }
    // The body can echo the request, so it is never read or logged.
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 429) {
      return { status: 'not_accepted', retryable: true, reason: 'rate_limited' };
    }
    if (response.status >= 500) {
      return { status: 'not_accepted', retryable: true, reason: 'provider_error' };
    }
    return { status: 'not_accepted', retryable: false, reason: 'provider_rejected' };
  }
}
