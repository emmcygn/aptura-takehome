import { isUtf8 } from 'node:buffer';
import dns from 'node:dns';
import net from 'node:net';
import { Duplex, type Readable } from 'node:stream';
import tls from 'node:tls';
import { domainToASCII } from 'node:url';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { Env } from '@aptura/config';
import {
  isValidEmailMessage,
  parseEmailMailbox,
  type EmailMessage,
  type EmailPort,
  type EmailSendResult,
} from '../email.js';

export interface SmtpEmailTimeouts {
  /** DNS, TCP, greeting, HELLO, TLS and login, default 10 seconds. */
  connectionTimeoutMs?: number;
  /** Waiting for the server greeting, default 5 seconds. */
  greetingTimeoutMs?: number;
  /** Inactivity on the socket, default 10 seconds. */
  socketTimeoutMs?: number;
  /** Entire send, default 30 seconds. */
  sendTimeoutMs?: number;
}

type EmailEnv = Pick<Env, 'SMTP_URL' | 'EMAIL_FROM' | 'NODE_ENV'>;

interface Endpoint {
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'local';
  credentials?: SMTPConnection.Credentials;
}

function endpoint(env: EmailEnv): Endpoint {
  try {
    const authority =
      /^smtps?:\/\/(?:[^/?#@\\\s\p{Cc}]+@)?(?:\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}.-]+)(?::[0-9]+)?$/iu;
    if (!authority.test(env.SMTP_URL)) throw new Error();
    const url = new URL(env.SMTP_URL);
    const host = url.hostname.startsWith('[')
      ? url.hostname.slice(1, -1)
      : domainToASCII(url.hostname);
    const secure = url.protocol === 'smtps:';
    const port = url.port ? Number(url.port) : secure ? 465 : 587;
    if (
      !port ||
      !host ||
      (!net.isIP(host) &&
        (host.length > 253 ||
          !host.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))))
    ) {
      throw new Error();
    }
    const local =
      host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));
    const localPlaintext = local && (env.NODE_ENV === 'test' || env.NODE_ENV === 'development');
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    if (
      Boolean(user) !== Boolean(pass) ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(user + pass) ||
      (env.SMTP_URL.includes('@') && (!user || !pass))
    ) {
      throw new Error();
    }
    return {
      host,
      port,
      security: secure ? 'tls' : localPlaintext ? 'local' : 'starttls',
      credentials: user ? { user, pass } : undefined,
    };
  } catch {
    throw new Error('Invalid SMTP configuration');
  }
}

function timeout(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError('SMTP timeouts must be positive timer durations');
  }
  return value;
}

const temporaryCodes = new Set([
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const wrapperCodes = new Set(['ECONNECTION', 'ESOCKET', 'EDNS', 'ETLS']);

function errorCodes(error: unknown, depth = 0): string[] {
  if (typeof error !== 'object' || !error || depth >= 8) return ['unclassified'];
  const { code, originalCode, cause, errors } = error as {
    code?: unknown;
    originalCode?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  const codes = [
    ...[code, originalCode].filter((value): value is string => typeof value === 'string'),
    ...(cause === undefined ? [] : errorCodes(cause, depth + 1)),
    ...(Array.isArray(errors)
      ? errors.flatMap((item: unknown) => errorCodes(item, depth + 1))
      : []),
  ];
  return codes.length ? codes : ['unclassified'];
}

const invalidMessage = {
  status: 'not_accepted',
  retryable: false,
  reason: 'invalid_message',
} as const;

// dns.lookup uses the OS resolver and cannot be cancelled. Hold the slot until
// its callback runs, even when a deadline has already destroyed the session.
const maxPendingLookups = 8;
let pendingLookups = 0;

type Stage =
  'greeting' | 'ehlo' | 'helo' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data' | 'final';
type Failure = 'connection_failed' | 'timeout' | 'smtp_failure';
const successCodes: Record<Stage, readonly number[]> = {
  greeting: [220],
  ehlo: [250],
  helo: [250],
  starttls: [220],
  auth: [235, 334],
  mail: [250],
  rcpt: [250, 251],
  data: [354],
  final: [250],
};
const localHostname = '[127.0.0.1]';
const terminator = Buffer.from('\r\n.\r\n');

function commandStage(command: string, lastStage: Stage | undefined): Stage | undefined {
  if (!/^[^\r\n]*\r\n$/.test(command)) return;
  if (command.startsWith('EHLO ')) return 'ehlo';
  if (command.startsWith('HELO ')) return 'helo';
  if (command.startsWith('MAIL FROM:')) return 'mail';
  if (command.startsWith('RCPT TO:')) return 'rcpt';
  if (command === 'DATA\r\n') return 'data';
  if (command.startsWith('AUTH ') || (lastStage === 'auth' && /^[\w+/=]*\r\n$/.test(command))) {
    return 'auth';
  }
}

// SMTPConnection's connected-socket option lets us observe plaintext SMTP bytes
// without touching its internals. This duplex also preserves transport backpressure.
class SmtpSession extends Duplex {
  private socket?: net.Socket;
  private plaintextSocket?: net.Socket;
  private connection?: SMTPConnection;
  private stream?: Readable;
  private setupTimer?: NodeJS.Timeout;
  private sendTimer?: NodeJS.Timeout;
  private greetingTimer?: NodeJS.Timeout;
  private dispatch?: NodeJS.Immediate;
  private setupDeadline = 0;
  private sendDeadline = 0;
  private setupComplete = false;
  private settled = false;
  private expected: Stage | undefined = 'greeting';
  private lastStage?: Stage;
  private fallbackRejection?: EmailSendResult;
  private dataIssued = false;
  private commandFlushed = true;
  private authChallenges = 0;
  private writingBody = false;
  private tail = Buffer.alloc(0);
  private reply = '';
  private endOfReply = false;
  private lineOffset = 0;
  private replyCode?: string;
  private enhancedStatusCodes = false;
  private enhancedCode?: string;
  private resolveResult!: (result: EmailSendResult) => void;
  private readonly result = new Promise<EmailSendResult>((resolve) => {
    this.resolveResult = resolve;
  });

  constructor(
    private readonly endpoint: Endpoint,
    private readonly limits: Required<SmtpEmailTimeouts>,
    private readonly envelope: { from: string; to: string[] },
  ) {
    super();
  }

  run(stream: Readable, startedAt: number): Promise<EmailSendResult> {
    this.stream = stream;
    // SMTPConnection installs its listener when send() starts.
    stream.on('error', () => this.fail('smtp_failure', false));
    this.setupDeadline = startedAt + this.limits.connectionTimeoutMs;
    this.sendDeadline = startedAt + this.limits.sendTimeoutMs;
    if (this.active()) {
      this.setupTimer = setTimeout(this.inactive, this.setupDeadline - performance.now());
      this.sendTimer = setTimeout(this.inactive, this.sendDeadline - performance.now());
      this.resolveHost();
    }
    return this.result;
  }

  private resolveHost(): void {
    const { host } = this.endpoint;
    if (net.isIP(host)) {
      this.dial();
      return;
    }
    if (host === 'localhost') {
      this.dial([
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ]);
      return;
    }
    if (pendingLookups >= maxPendingLookups) {
      this.fail('connection_failed', true);
      return;
    }
    pendingLookups++;
    try {
      dns.lookup(host, { all: true }, (error, addresses) => {
        pendingLookups--;
        if (!this.active()) return;
        if (error) this.connectionError(error);
        else if (addresses.length) this.dial(addresses);
        else this.fail('connection_failed', false);
      });
    } catch (error) {
      pendingLookups--;
      this.connectionError(error);
    }
  }

  private dial(addresses?: dns.LookupAddress[]): void {
    const { host, port, security } = this.endpoint;
    const options: net.TcpNetConnectOpts = { host, port };
    if (addresses) {
      options.autoSelectFamily = true;
      // The OS lookup already finished. Node can try all resolved addresses
      // without initiating a second uncancellable lookup.
      options.lookup = (_host, opts, done) => {
        if (opts.all) done(null, addresses);
        else done(null, addresses[0]?.address ?? '', addresses[0]?.family);
      };
    }
    try {
      const socket =
        security === 'tls'
          ? tls.connect({ ...options, ...this.tlsOptions() })
          : net.connect(options);
      this.watch(socket);
      socket.once(security === 'tls' ? 'secureConnect' : 'connect', () => {
        if (!this.active()) return;
        this.greetingTimer = setTimeout(this.greetingTimedOut, this.limits.greetingTimeoutMs);
        if (security === 'starttls') socket.on('data', this.receive);
        else this.startSmtp();
      });
    } catch (error) {
      this.connectionError(error);
    }
  }

  private tlsOptions(): tls.ConnectionOptions {
    const { host } = this.endpoint;
    return {
      host,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: true,
      checkServerIdentity: (_name, cert) => tls.checkServerIdentity(host, cert),
    };
  }

  private watch(socket: net.Socket): void {
    this.socket = socket;
    socket.on('error', this.connectionError);
    socket.once('end', this.disconnected);
    socket.once('close', this.disconnected);
    socket.on('timeout', this.inactive);
    socket.setTimeout(this.limits.socketTimeoutMs);
    socket.setNoDelay?.(true);
  }

  private inactive = (): void => {
    if (this.endOfReply) this.handleReply(true);
    this.fail('timeout', true);
  };

  private greetingTimedOut = (): void => {
    // A complete greeting already has a dispatch pending. The setup and send
    // deadlines still apply while dispatch checks for any queued extra bytes.
    if (!this.settled && !this.endOfReply) this.fail('timeout', true);
  };

  private disconnected = (): void => {
    if (this.settled) return;
    // Preserve a complete reply even if the peer closes before the scheduled dispatch.
    if (this.endOfReply) this.handleReply(true);
    this.fail('connection_failed', true);
  };

  private connectionError = (error: unknown): void => {
    if (this.settled) return;
    if (this.endOfReply) this.handleReply(true);
    const codes = errorCodes(error).filter((code) => !wrapperCodes.has(code));
    const retryable = codes.length > 0 && codes.every((code) => temporaryCodes.has(code));
    this.fail(codes.includes('ETIMEDOUT') ? 'timeout' : 'connection_failed', retryable);
  };

  private active(): boolean {
    if (this.settled) return false;
    const now = performance.now();
    if (now >= this.sendDeadline || (!this.setupComplete && now >= this.setupDeadline)) {
      this.fail('timeout', true);
      return false;
    }
    return true;
  }

  private fail(reason: Failure, retryable: boolean): void {
    this.finish(
      this.fallbackRejection ??
        (this.dataIssued
          ? { status: 'unknown', retryable: false, reason }
          : { status: 'not_accepted', retryable, reason }),
    );
  }

  private finish(result: EmailSendResult): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.setupTimer);
    clearTimeout(this.sendTimer);
    clearTimeout(this.greetingTimer);
    clearImmediate(this.dispatch);
    this.connection?.close();
    this.stream?.destroy();
    this.stream = undefined;
    this.destroy();
    // Keep the error handler during teardown so a pending TLS or write error is absorbed.
    this.socket?.destroy();
    this.plaintextSocket?.destroy();
    this.resolveResult(result);
  }

  private startSmtp(afterUpgrade = false): void {
    const secure = this.endpoint.security !== 'local';
    const options: SMTPConnection.Options & { socketCloseTimeout: number } = {
      connection: this as Duplex as net.Socket,
      name: localHostname,
      secure,
      secured: secure,
      // STARTTLS runs on the owned socket before SMTPConnection is attached.
      ignoreTLS: true,
      connectionTimeout: this.limits.connectionTimeoutMs,
      // The session enforces the greeting deadline on bytes received from the
      // socket. Nodemailer's timer covers only the setup budget while attached.
      greetingTimeout: this.limits.connectionTimeoutMs,
      socketCloseTimeout: 0,
    };
    const connection = new SMTPConnection(options);
    this.connection = connection;
    connection.on('error', this.connectionError);
    connection.on('end', this.disconnected);
    connection.connect(() => {
      if (!this.active()) return;
      const send = (error?: Error | null): void => {
        if (!this.active()) return;
        if (error || !this.stream) {
          this.fail('smtp_failure', false);
          return;
        }
        this.setupComplete = true;
        clearTimeout(this.setupTimer);
        connection.send(this.envelope, this.stream, () => this.fail('smtp_failure', false));
      };
      if (this.endpoint.credentials)
        connection.login({ credentials: this.endpoint.credentials }, send);
      else send();
    });
    this.socket?.on('data', this.receive);
    // STARTTLS resets the SMTP conversation but sends no new greeting.
    // Replay the validated greeting locally so Nodemailer starts with a fresh EHLO.
    if (afterUpgrade) this.receive(Buffer.from('220 Ready\r\n'));
  }

  // Required by the connected-socket interface. The actual socket owns inactivity.
  setTimeout(): this {
    return this;
  }

  override _read(): void {
    // The validated reply is supplied by receive().
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void,
  ): void {
    if (!this.active() || !this.socket) {
      done();
      return;
    }
    if (this.writingBody) {
      const bytes = this.tail.length ? Buffer.concat([this.tail, chunk]) : chunk;
      const dot = bytes.indexOf(terminator);
      if (dot !== -1 && dot + terminator.length !== bytes.length) {
        this.fail('smtp_failure', false);
        done();
        return;
      }
      this.tail = Buffer.from(bytes.subarray(-4));
      this.socket.write(chunk, (error) => {
        if (error) this.connectionError(error);
        else if (dot !== -1 && this.active()) {
          this.writingBody = false;
          this.expected = 'final';
        }
        done();
      });
      return;
    }

    const stage = commandStage(chunk.toString(), this.lastStage);
    // Allow just one command per reply. This also blocks a future Nodemailer
    // pipelined write or a standalone dot outside the validated DATA stream.
    if (!stage || this.expected) {
      this.fail('smtp_failure', false);
      done();
      return;
    }
    if (stage === 'data') this.dataIssued = true;
    this.writeCommand(stage, chunk, done);
  }

  private writeCommand(stage: Stage, chunk: string | Buffer, done?: () => void): void {
    this.expected = stage;
    this.commandFlushed = false;
    this.socket?.write(chunk, (error) => {
      if (error) this.connectionError(error);
      else this.commandFlushed = true;
      done?.();
    });
  }

  private receive = (chunk: Buffer): void => {
    if (!this.active()) return;
    if (
      !this.expected ||
      !this.commandFlushed ||
      this.endOfReply ||
      this.reply.length + chunk.length > 65_536
    ) {
      this.fail('smtp_failure', false);
      return;
    }
    this.reply += chunk.toString('latin1');
    for (
      let end = this.reply.indexOf('\n', this.lineOffset);
      end !== -1;
      end = this.reply.indexOf('\n', this.lineOffset)
    ) {
      const line = this.reply.slice(this.lineOffset, end + 1);
      const code =
        /^([2-5][0-5][0-9])(?:-[\t\x20-\x7e\x80-\xff]*| [\t\x20-\x7e\x80-\xff]+)?\r\n$/.exec(
          line,
        )?.[1];
      if (
        !code ||
        line.length > 512 ||
        (this.replyCode && this.replyCode !== code) ||
        !isUtf8(Buffer.from(line, 'latin1'))
      ) {
        this.fail('smtp_failure', false);
        return;
      }
      const stage = this.expected;
      // RFC 2034 requires an enhanced code on every line of a 2xx, 4xx or 5xx
      // reply when advertised, except in the greeting and HELO/EHLO replies.
      if (
        this.enhancedStatusCodes &&
        code[0] !== '3' &&
        stage !== 'greeting' &&
        stage !== 'ehlo' &&
        stage !== 'helo'
      ) {
        const enhancedCode = /^([245]\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2}))(?=[ \r])/.exec(
          line.slice(4),
        )?.[1];
        if (
          !enhancedCode ||
          enhancedCode[0] !== code[0] ||
          (this.enhancedCode && this.enhancedCode !== enhancedCode)
        ) {
          this.fail('smtp_failure', false);
          return;
        }
        this.enhancedCode = enhancedCode;
      }
      this.replyCode = code;
      this.lineOffset = end + 1;
      if (line[3] !== '-') {
        if (this.lineOffset !== this.reply.length) {
          this.fail('smtp_failure', false);
          return;
        }
        this.endOfReply = true;
        // Detect extra bytes already queued by the peer before letting the
        // reply advance the conversation or commit a terminal result.
        this.dispatch = setImmediate(() => this.handleReply());
        return;
      }
    }
    if (this.reply.length - this.lineOffset >= 512) this.fail('smtp_failure', false);
  };

  private handleReply(ending = false): void {
    if (this.settled || !this.expected || !this.endOfReply) return;
    clearImmediate(this.dispatch);
    const stage = this.expected;
    const code = Number(this.replyCode);
    const reply = this.reply;
    this.expected = undefined;
    this.lastStage = stage;
    this.reply = '';
    this.endOfReply = false;
    this.lineOffset = 0;
    this.replyCode = undefined;
    this.enhancedCode = undefined;
    if (stage === 'greeting') clearTimeout(this.greetingTimer);
    if (stage === 'helo' && successCodes.helo.includes(code)) {
      this.fallbackRejection = undefined;
      this.enhancedStatusCodes = false;
    }
    if (ending && stage !== 'final' && code < 400) return;

    if (code === 421 && this.dataIssued) {
      this.fail('smtp_failure', false);
      return;
    }

    if (code >= 400) {
      const rejection = {
        status: 'not_accepted',
        retryable: code < 500,
        reason: 'smtp_rejected',
      } as const;
      if (!ending && stage === 'ehlo' && this.connection && [500, 502, 504].includes(code)) {
        this.fallbackRejection = rejection;
        this.push(Buffer.from(reply, 'latin1'));
      } else {
        this.finish(rejection);
      }
      return;
    }

    if (
      !successCodes[stage].includes(code) ||
      (stage === 'auth' && code === 334 && ++this.authChallenges > 2)
    ) {
      this.fail('smtp_failure', false);
      return;
    }
    if (stage === 'final') {
      this.finish({ status: 'accepted' });
      return;
    }
    if (stage === 'ehlo') {
      this.enhancedStatusCodes = /\r\n250[- ]ENHANCEDSTATUSCODES[ \t]*\r\n/i.test(reply);
    }
    if (!this.connection) {
      this.prepareStartTls(stage, reply);
      return;
    }
    if (stage === 'ehlo' || stage === 'helo') {
      const requiresUtf8 = [this.envelope.from, ...this.envelope.to].some(
        (address) => Buffer.byteLength(address) !== address.length,
      );
      if (requiresUtf8 && (stage === 'helo' || !/\r\n250[- ]SMTPUTF8[ \t]*\r\n/i.test(reply))) {
        this.fail('smtp_failure', false);
        return;
      }
    }
    if (stage === 'data') this.writingBody = true;
    // Nodemailer 10.6.2 has no option to disable pipelining. Suppress the
    // capability at the boundary, including occurrences in free-form EHLO text.
    const validated = stage === 'ehlo' ? reply.replace(/PIPELINING/gi, 'X-DISABLED') : reply;
    this.push(Buffer.from(validated, 'latin1'));
  }

  private prepareStartTls(stage: Stage, reply: string): void {
    const socket = this.socket;
    if (!socket || !this.active()) return;
    if (stage === 'greeting') {
      this.writeCommand('ehlo', `EHLO ${localHostname}\r\n`);
    } else if (stage === 'ehlo') {
      if (!/\r\n250[- ]STARTTLS[ \t]*\r\n/i.test(reply)) {
        this.fail('smtp_failure', false);
        return;
      }
      this.writeCommand('starttls', 'STARTTLS\r\n');
    } else if (stage === 'starttls') {
      this.enhancedStatusCodes = false;
      this.plaintextSocket = socket;
      socket.removeListener('data', this.receive);
      socket.removeListener('timeout', this.inactive);
      socket.removeListener('end', this.disconnected);
      socket.removeListener('close', this.disconnected);
      socket.setTimeout(0);
      try {
        const upgraded = tls.connect({ ...this.tlsOptions(), socket });
        this.watch(upgraded);
        upgraded.once('secureConnect', () => {
          if (this.active()) {
            this.expected = 'greeting';
            this.startSmtp(true);
          }
        });
      } catch (error) {
        this.connectionError(error);
      }
    }
  }
}

export class SmtpEmail implements EmailPort {
  private readonly endpoint: Endpoint;
  private readonly from: NonNullable<ReturnType<typeof parseEmailMailbox>>;
  private readonly limits: Required<SmtpEmailTimeouts>;

  constructor(env: EmailEnv, timeouts: SmtpEmailTimeouts = {}) {
    const from = parseEmailMailbox(env.EMAIL_FROM);
    if (!from) throw new Error('Invalid email sender configuration');
    this.from = from;
    this.endpoint = endpoint(env);
    this.limits = {
      connectionTimeoutMs: timeout(timeouts.connectionTimeoutMs, 10_000),
      greetingTimeoutMs: timeout(timeouts.greetingTimeoutMs, 5_000),
      socketTimeoutMs: timeout(timeouts.socketTimeoutMs, 10_000),
      sendTimeoutMs: timeout(timeouts.sendTimeoutMs, 30_000),
    };
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    const startedAt = performance.now();
    if (!isValidEmailMessage(message)) return invalidMessage;
    const to = parseEmailMailbox(message.to);
    if (!to) return invalidMessage;

    let envelope: { from: string; to: string[] };
    let stream: Readable;
    try {
      const mime = new MailComposer({
        from: this.from,
        to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        messageId: message.messageId,
        ...(message.headers === undefined ? {} : { headers: { ...message.headers } }),
        disableUrlAccess: true,
        disableFileAccess: true,
      }).compile();
      const compiledEnvelope = mime.getEnvelope();
      if (
        compiledEnvelope.from !== this.from.address ||
        compiledEnvelope.to.length !== 1 ||
        compiledEnvelope.to[0] !== to.address
      ) {
        return invalidMessage;
      }
      envelope = { from: compiledEnvelope.from, to: compiledEnvelope.to };
      stream = mime.createReadStream();
    } catch {
      return invalidMessage;
    }
    // Every attempt owns and destroys its connection, including after success.
    return new SmtpSession(this.endpoint, this.limits, envelope).run(stream, startedAt);
  }
}
