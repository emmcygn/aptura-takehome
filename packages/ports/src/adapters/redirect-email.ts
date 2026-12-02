import type { Env } from '@aptura/config';
import {
  parseEmailMailbox,
  type EmailMessage,
  type EmailPort,
  type EmailSendResult,
} from '../email.js';
import { ResendEmail, type ResendEmailOptions } from './resend-email.js';
import { SmtpEmail } from './smtp-email.js';

/** `alice@example.com` → `a***@example.com`. Enough to tell recipients apart, no more. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1) return '***';
  return `${address[0]}***${address.slice(at)}`;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The safety redirect. Whoever a message is for, it goes to `redirectTo`. The original
 * recipient, masked, is shown at the start of the subject and in a note above the body.
 * Unsubscribe headers are dropped, so a click can't act for the real recipient.
 */
export function redirectMessage(message: EmailMessage, redirectTo: string): EmailMessage {
  const original = parseEmailMailbox(message.to)?.address ?? message.to;
  const shown = maskAddress(original);
  const note = `Demo redirect: this email was addressed to ${shown}. Every email from this environment goes to one inbox.`;
  const headers = Object.fromEntries(
    Object.entries(message.headers ?? {}).filter(
      ([name]) => !name.toLowerCase().startsWith('list-unsubscribe'),
    ),
  );
  const rest: EmailMessage = { ...message };
  delete rest.headers;
  return {
    ...rest,
    to: redirectTo,
    subject: `[to: ${shown}] ${message.subject}`,
    text: `${note}\n\n${message.text}`,
    html:
      `<div style="padding:8px 12px;margin:0 0 16px;border:1px dashed #878787;font:13px/1.4 sans-serif;color:#111111">${escapeHtml(note)}</div>` +
      message.html,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/** Sends every message through `inner`, redirected to the one address. */
export class RedirectEmail implements EmailPort {
  private readonly redirectTo: string;

  constructor(
    private readonly inner: EmailPort,
    redirectTo: string,
  ) {
    const parsed = parseEmailMailbox(redirectTo);
    if (!parsed) throw new Error('EMAIL_REDIRECT_TO is not a valid address');
    this.redirectTo = parsed.address;
  }

  send(message: EmailMessage): Promise<EmailSendResult> {
    return this.inner.send(redirectMessage(message, this.redirectTo));
  }
}

type EmailEnv = Pick<
  Env,
  | 'NODE_ENV'
  | 'SMTP_URL'
  | 'EMAIL_FROM'
  | 'EMAIL_TRANSPORT'
  | 'RESEND_API_KEY'
  | 'EMAIL_REDIRECT_TO'
>;

/**
 * The email port for this env. `smtp` (Mailpit locally) is redirected only when
 * EMAIL_REDIRECT_TO is set. `resend` is always redirected, and refuses to start without
 * the address, even if config validation was skipped.
 */
export function createEmailPort(env: EmailEnv, resend: ResendEmailOptions = {}): EmailPort {
  if (env.EMAIL_TRANSPORT === 'resend') {
    if (env.EMAIL_REDIRECT_TO === undefined) {
      throw new Error('EMAIL_REDIRECT_TO is required when EMAIL_TRANSPORT=resend');
    }
    return new RedirectEmail(new ResendEmail(env, resend), env.EMAIL_REDIRECT_TO);
  }
  const smtp = new SmtpEmail(env);
  return env.EMAIL_REDIRECT_TO === undefined
    ? smtp
    : new RedirectEmail(smtp, env.EMAIL_REDIRECT_TO);
}
