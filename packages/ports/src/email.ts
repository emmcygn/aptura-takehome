import { domainToASCII, domainToUnicode } from 'node:url';
import parseAddresses from 'nodemailer/lib/addressparser';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Optional bracketed Message-ID for tracing. Reusing it does not prevent duplicates. */
  messageId?: string;
  /**
   * Extra headers, such as `List-Unsubscribe` and `List-Unsubscribe-Post` (RFC 8058).
   * Names are header tokens; neither may hold line breaks or override a standard header.
   */
  headers?: Readonly<Record<string, string>>;
  /**
   * The same for every try of one send. Resend uses it to drop a repeat within 24 hours.
   * SMTP ignores it.
   */
  idempotencyKey?: string;
}

type SmtpFailureReason = 'smtp_rejected' | 'connection_failed' | 'timeout' | 'smtp_failure';
/** An HTTP email API refused (4xx), limited (429) or failed (5xx) the request. */
type HttpFailureReason = 'provider_rejected' | 'rate_limited' | 'provider_error';

/**
 * SMTP results rely on the configured server sending one final reply after
 * receiving the terminating dot. An early reply delivered after the dot write
 * or a contradictory reply delivered after settlement can escape detection.
 */
export type EmailSendResult =
  /** The server accepted the message for processing. Delivery is separate. */
  | { status: 'accepted'; /** The provider's ID, where it gives one. */ providerId?: string }
  | {
      status: 'not_accepted';
      retryable: boolean;
      reason: 'invalid_message' | SmtpFailureReason | HttpFailureReason;
    }
  | {
      status: 'unknown';
      retryable: false;
      reason: Exclude<SmtpFailureReason, 'smtp_rejected'>;
    };

export interface EmailPort {
  send(message: EmailMessage): Promise<EmailSendResult>;
}

const headerControl = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const headerName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,76}$/;
/** Headers a caller may not set: the adapter owns these. */
const reservedHeaders = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'subject',
  'date',
  'message-id',
  'sender',
  'return-path',
  'content-type',
  'content-transfer-encoding',
  'mime-version',
]);

function validHeaders(headers: unknown): boolean {
  if (headers === undefined) return true;
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) return false;
  const entries = Object.entries(headers);
  return (
    entries.length <= 10 &&
    entries.every(
      ([name, value]) =>
        headerName.test(name) &&
        !reservedHeaders.has(name.toLowerCase()) &&
        typeof value === 'string' &&
        value.length <= 998 &&
        !headerControl.test(value),
    )
  );
}
const dotAtomPart = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const domainLiteral = /^\[[!-Z^-~]*\]$/;

// Keep the input grammar narrow enough that both the header and SMTP envelope
// describe the same mailbox. Nodemailer's parser also accepts groups and repairs
// malformed input, so its result alone cannot validate the original string.
const displayAddress = /^((?:"(?:[^"\\<>]|\\["\\])*"|[^"<>(),:;@\\]+)\s*)?<(.+)>$/u;
const mailbox =
  /^("(?:[^"\\<>]|\\[ -~])+"|[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+(?:\.[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+)*)@([\p{L}\p{M}\p{N}.-]+)$/u;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function parseEmailMailbox(value: unknown): { name: string; address: string } | undefined {
  if (typeof value !== 'string' || value.length > 998 || headerControl.test(value)) return;
  const input = value.trim();
  const address = displayAddress.exec(input)?.[2] ?? input;
  const match = mailbox.exec(address);
  if (!match?.[1] || !match[2] || Buffer.byteLength(match[1]) > 64 || /[<>]/.test(address)) return;

  const [parsed, ...others] = parseAddresses(input);
  if (!parsed || others.length || !('address' in parsed) || parsed.address !== address) return;

  const asciiDomain = domainToASCII(match[2]);
  if (
    asciiDomain.length > 253 ||
    !asciiDomain.split('.').every((label) => domainLabel.test(label))
  ) {
    return;
  }
  const domain =
    Buffer.byteLength(match[1]) === match[1].length ? asciiDomain : domainToUnicode(asciiDomain);
  const normalized = match[1] + '@' + domain;
  if (Buffer.byteLength(normalized) > 254) return;
  return { name: parsed.name, address: normalized };
}

export function isValidEmailMessage(message: EmailMessage): boolean {
  if (
    !message ||
    !parseEmailMailbox(message.to) ||
    typeof message.subject !== 'string' ||
    headerControl.test(message.subject) ||
    typeof message.text !== 'string' ||
    typeof message.html !== 'string' ||
    !validHeaders(message.headers) ||
    (message.idempotencyKey !== undefined &&
      (typeof message.idempotencyKey !== 'string' ||
        !/^[\x21-\x7e]{1,256}$/.test(message.idempotencyKey)))
  ) {
    return false;
  }

  const id = message.messageId;
  if (id === undefined) return true;
  if (
    typeof id !== 'string' ||
    id.length > 986 ||
    headerControl.test(id) ||
    !id.startsWith('<') ||
    !id.endsWith('>')
  ) {
    return false;
  }

  const at = id.indexOf('@');
  if (at < 0) return false;
  const left = id.slice(1, at);
  const right = id.slice(at + 1, -1);
  return (
    left.split('.').every((part) => dotAtomPart.test(part)) &&
    (right.split('.').every((part) => dotAtomPart.test(part)) || domainLiteral.test(right))
  );
}
