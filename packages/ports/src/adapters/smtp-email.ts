import { Readable } from 'node:stream';
import { createTransport } from 'nodemailer';
import { parseConnectionUrl } from 'nodemailer/lib/shared';
import SMTPTransport, { type SMTPTransportOptions } from 'nodemailer/lib/smtp-transport';
import type { Env } from '@aptura/config';
import {
  isValidEmailMessage,
  type EmailMessage,
  type EmailPort,
  type EmailSendResult,
} from '../email.js';

export interface SmtpEmailTimeouts {
  /** DNS and SMTP connection setup, default 10 seconds. */
  connectionTimeoutMs?: number;
  /** Waiting for the server greeting, default 5 seconds. */
  greetingTimeoutMs?: number;
  /** Inactivity on the socket, default 10 seconds. */
  socketTimeoutMs?: number;
  /** Entire send, default 30 seconds. */
  sendTimeoutMs?: number;
}

function timeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError('SMTP timeouts must be positive timer durations');
  }
  return value;
}

function failure(error: unknown, dataStarted: boolean): EmailSendResult {
  const { code, command, responseCode, response } =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; command?: unknown; responseCode?: unknown; response?: unknown })
      : {};

  // CONN can carry an unterminated reply from a lost socket. After DATA, only a
  // negative reply handled by Nodemailer's final DATA callback proves rejection.
  const explicitReply = dataStarted
    ? command === 'DATA' && code === 'EMESSAGE'
    : code === 'EENVELOPE' ||
      code === 'EAUTH' ||
      code === 'EPROTOCOL' ||
      command === 'EHLO' ||
      command === 'STARTTLS';
  if (
    explicitReply &&
    typeof response === 'string' &&
    /^[45]\d{2}(?:[ -]|$)/.test(response) &&
    responseCode === Number(response.slice(0, 3))
  ) {
    return { status: 'not_accepted', retryable: responseCode < 500, reason: 'smtp_rejected' };
  }

  if (!dataStarted && code === 'EENVELOPE' && command === 'API') {
    return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };
  }
  const reason =
    code === 'EABORT' || code === 'ETIMEDOUT'
      ? 'timeout'
      : code === 'ECONNECTION' || code === 'ESOCKET' || code === 'EDNS'
        ? 'connection_failed'
        : 'smtp_failure';
  return dataStarted
    ? { status: 'unknown', retryable: false, reason }
    : { status: 'not_accepted', retryable: reason !== 'smtp_failure', reason };
}

export class SmtpEmail implements EmailPort {
  private readonly options: SMTPTransportOptions;
  private readonly from: string;
  private readonly sendTimeoutMs: number;

  constructor(env: Pick<Env, 'SMTP_URL' | 'EMAIL_FROM'>, timeouts: SmtpEmailTimeouts = {}) {
    if (!env.EMAIL_FROM.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(env.EMAIL_FROM)) {
      throw new Error('Invalid email sender configuration');
    }

    let connectionOptions: SMTPTransportOptions;
    try {
      const { hostname, protocol } = new URL(env.SMTP_URL);
      if (!hostname || (protocol !== 'smtp:' && protocol !== 'smtps:')) {
        throw new Error('Expected an SMTP URL');
      }
      connectionOptions = parseConnectionUrl(env.SMTP_URL);
    } catch {
      throw new Error('Invalid SMTP configuration');
    }
    this.sendTimeoutMs = timeout(timeouts.sendTimeoutMs, 30_000);
    this.options = {
      ...connectionOptions,
      url: undefined,
      connection: undefined,
      socket: undefined,
      connectionTimeout: Math.min(
        timeout(timeouts.connectionTimeoutMs, 10_000),
        this.sendTimeoutMs,
      ),
      greetingTimeout: timeout(timeouts.greetingTimeoutMs, 5_000),
      socketTimeout: timeout(timeouts.socketTimeoutMs, 10_000),
      socketCloseTimeout: 0,
      logger: false,
      debug: false,
      transactionLog: false,
      lmtp: false,
    };
    this.from = env.EMAIL_FROM;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (!isValidEmailMessage(message)) {
      return { status: 'not_accepted', retryable: false, reason: 'invalid_message' };
    }

    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), this.sendTimeoutMs);
    const data: { started: boolean; stream?: Readable } = { started: false };
    try {
      // Each attempt owns one unpooled connection. Nodemailer closes it on
      // completion or abort, and socketCloseTimeout: 0 destroys it immediately.
      const transport = createTransport(new SMTPTransport(this.options));
      transport.use('stream', (mail, done) => {
        const createReadStream = mail.message.createReadStream.bind(mail.message);
        // SMTPConnection starts reading this stream only after DATA is allowed.
        // Create the MIME stream lazily so it also stops if Nodemailer aborts.
        mail.message.createReadStream = (options) => {
          data.stream = Readable.from(
            (async function* () {
              data.started = true;
              // Node's async iterator closes the MIME stream when iteration stops.
              yield* createReadStream(options).iterator();
            })(),
            { objectMode: false },
          );
          return data.stream;
        };
        done();
      });

      const mail = {
        from: this.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        messageId: message.messageId,
        signal: controller.signal,
      };
      const info = await transport.sendMail(mail);
      // Nodemailer checks the first digit of the final reply. Require a
      // complete positive SMTP status and at least one accepted recipient.
      if (
        data.stream?.readableEnded &&
        info.accepted.length > 0 &&
        /^2\d{2}(?:[ -]|$)/.test(info.response)
      ) {
        return { status: 'accepted' };
      }
      return { status: 'unknown', retryable: false, reason: 'smtp_failure' };
    } catch (error) {
      return failure(error, data.started);
    } finally {
      clearTimeout(deadline);
      data.stream?.destroy();
    }
  }
}
