import dns from 'node:dns';
import tls from 'node:tls';
import net from 'node:net';
import { Duplex, Readable } from 'node:stream';
import MimeNode from 'nodemailer/lib/mime-node';
import { afterEach, expect, it, vi } from 'vitest';
import { SmtpEmail } from './smtp-email.js';

const env = {
  NODE_ENV: 'test',
  SMTP_URL: 'smtp://127.0.0.1:1025',
  EMAIL_FROM: 'Aptura <from@example.test>',
} as const;
const message = { to: 'ok@example.test', subject: 'Hello', text: 'Text', html: '<p>Text</p>' };
const unclear = { status: 'unknown', retryable: false, reason: 'smtp_failure' };
const invalid = { status: 'not_accepted', retryable: false, reason: 'invalid_message' };

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Stage = 'greeting' | 'EHLO' | 'HELO' | 'STARTTLS' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'dot';
type Reply = (stage: Stage, socket: ServerSocket) => boolean | void;

class ServerSocket extends Duplex {
  private buffer = '';
  private data = false;
  readonly commands: string[] = [];
  readonly lines: string[] = [];
  dots = 0;
  holdBody = false;
  holdDot = false;
  bodyStarted = barrier();
  private releaseBody?: () => void;

  resumeBody(): void {
    this.releaseBody?.();
  }

  constructor(private readonly reply: Reply) {
    super({ allowHalfOpen: true, writableHighWaterMark: 1 });
  }

  setTimeout(): this {
    return this;
  }

  override _read(): void {
    // The fake server writes replies with push().
  }

  respond(stage: Stage): void {
    if (this.reply(stage, this)) return;
    const replies = {
      greeting: '220 Ready',
      EHLO: '250-fake.example.test\r\n250-PIPELINING\r\n250-AUTH PLAIN\r\n250 SMTPUTF8',
      HELO: '250 Ready',
      STARTTLS: '220 Ready',
      AUTH: '235 Logged in',
      MAIL: '250 Sender OK',
      RCPT: '250 Recipient OK',
      DATA: '354 Send message',
      dot: '250 Queued',
    };
    this.push(replies[stage] + '\r\n');
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    if (
      this.data &&
      (this.holdBody || (this.holdDot && /(?:^|\r\n)\.\r\n$/.test(chunk.toString())))
    ) {
      this.holdBody = false;
      this.holdDot = false;
      this.bodyStarted.resolve();
      this.releaseBody = () => this._write(chunk, _encoding, done);
      return;
    }
    this.buffer += chunk.toString();
    let end: number;
    while ((end = this.buffer.indexOf('\r\n')) !== -1) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      this.lines.push(line);
      if (this.data) {
        if (line === '.') {
          this.dots++;
          this.data = false;
          setImmediate(() => this.respond('dot'));
        }
      } else {
        const command = line.split(' ')[0] as Stage;
        this.commands.push(command);
        if (command === 'DATA') this.data = true;
        setImmediate(() => this.respond(command));
      }
    }
    done();
  }
}

function server(reply: Reply = () => undefined): ServerSocket {
  const socket = new ServerSocket(reply);
  vi.spyOn(net, 'connect').mockImplementation((...args: unknown[]) => {
    setImmediate(() => {
      for (const arg of args) if (typeof arg === 'function') arg();
      socket.emit('connect');
      socket.respond('greeting');
    });
    return socket as unknown as net.Socket;
  });
  return socket;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('treats a split mixed final reply as unknown after the server receives the dot', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'dot') {
      peer.push('451-Temporary failure\r\n');
      setImmediate(() => peer.push('250 Queued\r\n'));
      return true;
    }
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(unclear);
  expect(socket.dots).toBe(1);
});

it.each([450, 550])('never finishes empty DATA after a pipelined RCPT %i', async (code) => {
  const socket = server((stage, peer) => {
    if (stage === 'RCPT') {
      peer.push(`${code} Recipient denied\r\n`);
      return true;
    }
  });
  const result = await new SmtpEmail(env).send(message);
  expect(result).toEqual({
    status: 'not_accepted',
    retryable: code === 450,
    reason: 'smtp_rejected',
  });
  expect({ commands: socket.commands, dots: socket.dots }).toEqual({
    commands: ['EHLO', 'MAIL', 'RCPT'],
    dots: 0,
  });
});

it('treats 250 in place of 354 as unknown', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'DATA') {
      peer.push('250 Too early\r\n');
      return true;
    }
  });
  await expect(new SmtpEmail(env, { sendTimeoutMs: 500 }).send(message)).resolves.toEqual(unclear);
  expect(socket.dots).toBe(0);
});

it('treats an extra final reply as unknown', async () => {
  server((stage, peer) => {
    if (stage === 'dot') {
      peer.push('250 Queued\r\n550 Extra\r\n');
      return true;
    }
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(unclear);
});

it('preserves a permanent MAIL rejection immediately followed by disconnect', async () => {
  server((stage, peer) => {
    if (stage === 'MAIL') {
      peer.push('550 Sender denied\r\n');
      peer.push(null);
      return true;
    }
    return ['RCPT', 'DATA'].includes(stage);
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual({
    status: 'not_accepted',
    retryable: false,
    reason: 'smtp_rejected',
  });
});

it.each([
  'Empty:;',
  'Group: "Last, First" <ok@example.test>, two@example.test;',
  'ok@example.test,',
  'name without an address',
])('rejects ambiguous recipients before dialing (%s)', async (to) => {
  const socket = server();
  await expect(new SmtpEmail(env).send({ ...message, to })).resolves.toEqual(invalid);
  expect(socket.commands).toEqual([]);
});

it('does not accept an early 250 while the body is backpressured', async () => {
  const socket = server();
  socket.holdBody = true;
  const mimeEnded = barrier();
  const wrapperEnded = barrier();
  const from = Readable.from;
  let legacyWrapper: Readable | undefined;
  vi.spyOn(Readable, 'from').mockImplementation((source, options) => {
    // The baseline wraps the MIME source in Readable.from(). Wait for that
    // readable to end too, so the early reply tests socket order only.
    legacyWrapper = from(source, options).once('end', wrapperEnded.resolve);
    return legacyWrapper;
  });
  const createReadStream = MimeNode.prototype.createReadStream;
  vi.spyOn(MimeNode.prototype, 'createReadStream').mockImplementation(function (
    this: MimeNode,
    ...args
  ) {
    return createReadStream.apply(this, args).once('end', mimeEnded.resolve);
  });
  const sent = new SmtpEmail(env).send({ ...message, text: '', html: '' });
  await Promise.all([socket.bodyStarted.promise, mimeEnded.promise]);
  if (legacyWrapper) await wrapperEnded.promise;
  socket.push('250 Early\r\n');
  await expect(sent).resolves.toEqual(unclear);
  expect(socket.dots).toBe(0);
  expect(socket.destroyed).toBe(true);
});

it('accepts a slow send after the server sees the complete MIME message and dot', async () => {
  const socket = server();
  socket.holdBody = true;
  const sent = new SmtpEmail(env).send({
    ...message,
    text: '.\nbody',
    messageId: '<trace@example.test>',
  });
  await socket.bodyStarted.promise;
  expect(socket.dots).toBe(0);
  socket.resumeBody();
  await expect(sent).resolves.toEqual({ status: 'accepted' });
  expect(socket.dots).toBe(1);
  expect(socket.destroyed).toBe(true);
});

it.each([
  'tls.rejectUnauthorized=false',
  'tls.path=/tmp/smtp',
  'service=SES',
  'customAuth=secret',
  'logger=true',
  'connectionTimeout=999',
  '',
])('rejects query options or a bare query delimiter (%s)', (query) => {
  expect(() => new SmtpEmail({ ...env, SMTP_URL: env.SMTP_URL + '?' + query })).toThrow(
    'Invalid SMTP configuration',
  );
});

it.each(['Empty:;', 'one@example.test, two@example.test'])(
  'rejects an invalid sender at startup (%s)',
  (EMAIL_FROM) => {
    expect(() => new SmtpEmail({ ...env, EMAIL_FROM })).toThrow(
      'Invalid email sender configuration',
    );
  },
);

it('rejects plaintext in production even for localhost', () => {
  const production = { ...env, NODE_ENV: 'production' } as const;
  const socket = server();
  const sent = new SmtpEmail(production, { sendTimeoutMs: 100 }).send(message);
  return expect(sent)
    .resolves.toEqual({ status: 'not_accepted', retryable: false, reason: 'smtp_failure' })
    .finally(() => {
      expect(socket.commands).toEqual(['EHLO']);
    });
});

it.each(['CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])(
  'never retries a TLS failure (%s)',
  async (code) => {
    vi.spyOn(tls, 'connect').mockImplementation(() => {
      const socket = new ServerSocket(() => undefined);
      setImmediate(() => socket.emit('error', Object.assign(new Error('private'), { code })));
      return socket as unknown as tls.TLSSocket;
    });
    await expect(
      new SmtpEmail({ ...env, SMTP_URL: 'smtps://127.0.0.1:465' }).send(message),
    ).resolves.toEqual({
      status: 'not_accepted',
      retryable: false,
      reason: 'connection_failed',
    });
  },
);

it('limits setup while the peer stalls EHLO', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const reached = barrier();
  const socket = server((stage) => {
    if (stage === 'EHLO') {
      reached.resolve();
      return true;
    }
  });
  const sent = new SmtpEmail(env, { connectionTimeoutMs: 50, sendTimeoutMs: 500 }).send(message);
  await reached.promise;
  const pending = Symbol('pending');
  await vi.advanceTimersByTimeAsync(50);
  expect(await Promise.race([sent, Promise.resolve(pending)])).toEqual({
    status: 'not_accepted',
    retryable: true,
    reason: 'timeout',
  });
  expect(socket.destroyed).toBe(true);
});

const preDataStages = ['greeting', 'EHLO', 'AUTH', 'MAIL', 'RCPT'] as const;
const transactionStages = [...preDataStages, 'DATA', 'dot'] as const;
const authEnv = { ...env, SMTP_URL: 'smtp://user:secret@127.0.0.1:1025' };

it.each(transactionStages)('classifies a disconnect at %s', async (at) => {
  const socket = server((stage, peer) => {
    if (stage === at) {
      peer.push(null);
      return true;
    }
  });
  const uncertain = at === 'DATA' || at === 'dot';
  await expect(new SmtpEmail(authEnv).send(message)).resolves.toEqual({
    status: uncertain ? 'unknown' : 'not_accepted',
    retryable: !uncertain,
    reason: 'connection_failed',
  });
  expect(socket.destroyed).toBe(true);
});

it.each(transactionStages.flatMap((stage) => [450, 550].map((code) => [stage, code] as const)))(
  'keeps a complete rejection at %s (%i) through a subsequent FIN',
  async (at, code) => {
    const socket = server((stage, peer) => {
      if (stage === at) {
        peer.push(`${code} First line\r\n`);
        peer.push(null);
        return true;
      }
    });
    await expect(new SmtpEmail(authEnv).send(message)).resolves.toEqual({
      status: 'not_accepted',
      retryable: code === 450,
      reason: 'smtp_rejected',
    });
    expect(socket.dots).toBe(at === 'dot' ? 1 : 0);
    expect(socket.destroyed).toBe(true);
  },
);

it.each(transactionStages)('rejects a mixed reply at %s with the exact uncertainty', async (at) => {
  server((stage, peer) => {
    if (stage === at) {
      peer.push('450-Temporary\r\n550 Permanent\r\n');
      return true;
    }
  });
  await expect(new SmtpEmail(authEnv).send(message)).resolves.toEqual(
    at === 'DATA' || at === 'dot' ? unclear : { ...unclear, status: 'not_accepted' },
  );
});

it.each([
  [
    '451-Temporary\r\n451 Deferred\r\n',
    { status: 'not_accepted', retryable: true, reason: 'smtp_rejected' },
  ],
  ['550 Denied\r\n', { status: 'not_accepted', retryable: false, reason: 'smtp_rejected' }],
  ['451-Temporary\r\n', { status: 'unknown', retryable: false, reason: 'connection_failed' }],
  ['451 Deferred', { status: 'unknown', retryable: false, reason: 'connection_failed' }],
  ['250', { status: 'unknown', retryable: false, reason: 'connection_failed' }],
  ['250-Continuation\r\n250\r\n', { status: 'accepted' }],
  ['250\r\n', { status: 'accepted' }],
  ['250 Queued\n', unclear],
  ['250\tQueued\r\n', unclear],
  ['250 \r\n', unclear],
  ['251 Forwarded\r\n', unclear],
  ['354 Too late\r\n', unclear],
  ['250 Queued\r\n550', unclear],
] as const)(
  'classifies complete, partial and invalid final replies (%#)',
  async (reply, result) => {
    const socket = server((stage, peer) => {
      if (stage === 'dot') {
        peer.push(reply);
        peer.push(null);
        return true;
      }
    });
    await expect(new SmtpEmail(env).send(message)).resolves.toEqual(result);
    expect(socket.dots).toBe(1);
  },
);

it.each([
  '"Last, First" <ok@example.test>',
  '"quoted, mailbox"@example.test',
  'person@jõgeva.ee',
  'é@jõgeva.ee',
])('compiles and sends exactly one supported mailbox (%s)', async (to) => {
  const socket = server();
  await expect(new SmtpEmail(env).send({ ...message, to })).resolves.toEqual({
    status: 'accepted',
  });
  expect(socket.commands).toEqual(['EHLO', 'MAIL', 'RCPT', 'DATA']);
  expect(socket.dots).toBe(1);
});

it.each(['production', 'test'] as const)(
  'uses certificate-checked implicit TLS for the SES URL in %s',
  async (NODE_ENV) => {
    const socket = new ServerSocket(() => undefined);
    const dial = neverPlaintext();
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1) as (error: null, addresses: dns.LookupAddress[]) => void;
      callback(null, [{ address: '192.0.2.1', family: 4 }]);
    });
    const connect = vi.spyOn(tls, 'connect').mockImplementation(() => {
      setImmediate(() => {
        socket.emit('secureConnect');
        socket.respond('greeting');
      });
      return socket as unknown as tls.TLSSocket;
    });
    await expect(
      new SmtpEmail({
        NODE_ENV,
        EMAIL_FROM: env.EMAIL_FROM,
        SMTP_URL: 'smtps://USER:PASS%2F%2B@email-smtp.eu-west-2.amazonaws.com:465',
      }).send(message),
    ).resolves.toEqual({ status: 'accepted' });
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'email-smtp.eu-west-2.amazonaws.com',
        port: 465,
        servername: 'email-smtp.eu-west-2.amazonaws.com',
        rejectUnauthorized: true,
      }),
    );
    expect(lookup).toHaveBeenCalledOnce();
    expect(dial).not.toHaveBeenCalled();
    expect(socket.lines).toContain(
      'AUTH PLAIN ' + Buffer.from('\0USER\0PASS/+').toString('base64'),
    );
    expect(socket.destroyed).toBe(true);
  },
);

function neverPlaintext() {
  return vi.spyOn(net, 'connect').mockImplementation(() => {
    throw new Error('Unexpected plaintext dial');
  });
}

function advertiseStartTls(stage: Stage, peer: ServerSocket): boolean {
  if (stage !== 'EHLO') return false;
  peer.push('250-fake.example.test\r\n250 STARTTLS\r\n');
  return true;
}

const startTlsEnv = { ...authEnv, NODE_ENV: 'production' } as const;

it('negotiates STARTTLS before authenticating or sending over production smtp', async () => {
  const socket = server(advertiseStartTls);
  const encrypted = new ServerSocket(() => undefined);
  const connect = vi.spyOn(tls, 'connect').mockImplementation(() => {
    setImmediate(() => encrypted.emit('secureConnect'));
    return encrypted as unknown as tls.TLSSocket;
  });
  await expect(new SmtpEmail(startTlsEnv).send(message)).resolves.toEqual({ status: 'accepted' });
  expect(socket.commands).toEqual(['EHLO', 'STARTTLS']);
  expect(connect).toHaveBeenCalledWith(
    expect.objectContaining({
      host: '127.0.0.1',
      socket,
      rejectUnauthorized: true,
    }),
  );
  expect(encrypted.commands).toEqual(['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']);
  expect(encrypted.dots).toBe(1);
  expect(socket.destroyed && encrypted.destroyed).toBe(true);
});

it.each(['greeting', 'EHLO', 'STARTTLS', 'TLS handshake', 'AUTH'] as const)(
  'uses the absolute setup budget when %s stalls',
  async (at) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const reached = barrier();
    const cap = (stage: Stage, peer: ServerSocket): boolean => {
      if (stage === at) {
        reached.resolve();
        return true;
      }
      return advertiseStartTls(stage, peer);
    };
    const socket = server(cap);
    const encrypted = new ServerSocket((stage) => {
      if (stage === at) {
        reached.resolve();
        return true;
      }
    });
    vi.spyOn(tls, 'connect').mockImplementation(() => {
      if (at === 'TLS handshake') reached.resolve();
      else setImmediate(() => encrypted.emit('secureConnect'));
      return encrypted as unknown as tls.TLSSocket;
    });
    const sent = new SmtpEmail(startTlsEnv, { connectionTimeoutMs: 50, sendTimeoutMs: 500 }).send(
      message,
    );
    await reached.promise;
    await vi.advanceTimersByTimeAsync(50);
    await expect(sent).resolves.toEqual({
      status: 'not_accepted',
      retryable: true,
      reason: 'timeout',
    });
    expect(socket.destroyed).toBe(true);
    if (at === 'TLS handshake' || at === 'AUTH') {
      expect(encrypted.destroyed).toBe(true);
      encrypted.emit('secureConnect');
      expect(encrypted.commands).not.toContain('MAIL');
    }
  },
);

it.each([450, 550, 354, 'disconnect'] as const)(
  'handles STARTTLS reply %s before sending credentials',
  async (code) => {
    const socket = server((stage, peer) => {
      if (stage === 'STARTTLS') {
        if (code === 'disconnect') peer.push(null);
        else peer.push(`${code} Reply\r\n`);
        return true;
      }
      return advertiseStartTls(stage, peer);
    });
    const upgrade = vi.spyOn(tls, 'connect').mockImplementation(() => {
      throw new Error('Unexpected TLS upgrade');
    });
    await expect(new SmtpEmail(startTlsEnv).send(message)).resolves.toEqual({
      status: 'not_accepted',
      retryable: code === 450 || code === 'disconnect',
      reason:
        code === 'disconnect'
          ? 'connection_failed'
          : code === 354
            ? 'smtp_failure'
            : 'smtp_rejected',
    });
    expect(upgrade).not.toHaveBeenCalled();
    expect(socket.commands).toEqual(['EHLO', 'STARTTLS']);
    expect(socket.destroyed).toBe(true);
  },
);

it('times out one DATA send and destroys its socket while two concurrent sends succeed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const waiting = barrier();
  const stalled = new ServerSocket((stage) => {
    if (stage === 'dot') {
      waiting.resolve();
      return true;
    }
  });
  const healthy = [new ServerSocket(() => undefined), new ServerSocket(() => undefined)];
  const peers = [stalled, ...healthy];
  vi.spyOn(net, 'connect').mockImplementation((...args: unknown[]) => {
    const peer = peers.shift();
    if (!peer) throw new Error('Unexpected connection');
    setImmediate(() => {
      for (const arg of args) if (typeof arg === 'function') arg();
      peer.emit('connect');
      peer.respond('greeting');
    });
    return peer as unknown as net.Socket;
  });
  const client = new SmtpEmail(env, { sendTimeoutMs: 1_000 });
  const sent = client.send(message);
  const otherSends = Promise.all(healthy.map(() => client.send(message)));
  await waiting.promise;
  expect(await otherSends).toEqual([{ status: 'accepted' }, { status: 'accepted' }]);
  expect(healthy.every((peer) => peer.destroyed)).toBe(true);
  expect(stalled.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(sent).resolves.toEqual({ status: 'unknown', retryable: false, reason: 'timeout' });
  expect(stalled.destroyed).toBe(true);
  expect(stalled.readableEnded).toBe(false); // The peer never sent FIN.
  stalled.emit('data', Buffer.from('250 Late acceptance\r\n'));
  stalled.emit('error', new Error('Late socket failure'));
  await expect(sent).resolves.toEqual({ status: 'unknown', retryable: false, reason: 'timeout' });
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the MIME body and trace ID on the accepted wire message', async () => {
  const socket = server();
  await expect(
    new SmtpEmail(env).send({
      ...message,
      text: 'Body\r\nBcc: body@example.test\r\n.\r\nAfter',
      html: '',
      messageId: '<fixed@example.test>',
    }),
  ).resolves.toEqual({ status: 'accepted' });
  expect(socket.lines).toEqual(
    expect.arrayContaining([
      'Message-ID: <fixed@example.test>',
      '',
      'Body',
      'Bcc: body@example.test',
      '..',
      'After',
      '.',
    ]),
  );
  expect(socket.lines.indexOf('Bcc: body@example.test')).toBeGreaterThan(socket.lines.indexOf(''));
  expect(socket.dots).toBe(1);
});

it.each(['greeting', 'MAIL'] as const)(
  'honours the independent %s inactivity budget',
  async (at) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const reached = barrier();
    const socket = server((stage) => {
      if (stage === at) {
        reached.resolve();
        return true;
      }
    });
    const sent = new SmtpEmail(env, { greetingTimeoutMs: 50 }).send(message);
    await reached.promise;
    if (at === 'greeting') await vi.advanceTimersByTimeAsync(50);
    else socket.emit('timeout');
    await expect(sent).resolves.toEqual({
      status: 'not_accepted',
      retryable: true,
      reason: 'timeout',
    });
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('handles permanent HELO rejection after an unsupported EHLO', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') peer.push('502 Unsupported\r\n');
    else if (stage === 'HELO') peer.push('550 Denied\r\n');
    else return false;
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual({
    status: 'not_accepted',
    retryable: false,
    reason: 'smtp_rejected',
  });
  expect(socket.commands).toEqual(['EHLO', 'HELO']);
});

it('rejects an internationalized envelope when the server lacks SMTPUTF8', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') {
      peer.push('250-fake.example.test\r\n250 AUTH PLAIN\r\n');
      return true;
    }
  });
  await expect(new SmtpEmail(env).send({ ...message, to: 'é@example.test' })).resolves.toEqual({
    status: 'not_accepted',
    retryable: false,
    reason: 'smtp_failure',
  });
  expect(socket.commands).toEqual(['EHLO']);
});

it('does not accept an early reply while the dot write is pending', async () => {
  const socket = server();
  socket.holdDot = true;
  const sent = new SmtpEmail(env).send(message);
  await socket.bodyStarted.promise;
  socket.push('250 Early\r\n');
  await expect(sent).resolves.toEqual(unclear);
  expect(socket.dots).toBe(0);
  expect(socket.destroyed).toBe(true);
});

it.each([
  ['greeting', 250],
  ['EHLO', 220],
  ['AUTH', 250],
  ['MAIL', 251],
  ['RCPT', 354],
  ['DATA', 250],
  ['dot', 251],
] as const)('rejects an unexpected %s success code %i', async (at, code) => {
  server((stage, peer) => {
    if (stage === at) {
      peer.push(`${code} Unexpected reply\r\n`);
      return true;
    }
  });
  await expect(new SmtpEmail(authEnv).send(message)).resolves.toEqual(
    at === 'DATA' || at === 'dot' ? unclear : { ...unclear, status: 'not_accepted' },
  );
});

const temporaryRejection = { status: 'not_accepted', retryable: true, reason: 'smtp_rejected' };
const permanentRejection = { ...temporaryRejection, retryable: false };
const accepted = { status: 'accepted' };
const unclearBeforeData = { ...unclear, status: 'not_accepted' };
const enhancedEhlo = '250-fake.example.test\r\n250 eNhAnCeDsTaTuScOdEs\r\n';

function enhancedEnvelope(stage: Stage, peer: ServerSocket): boolean {
  if (stage !== 'MAIL' && stage !== 'RCPT') return false;
  peer.push('250 2.1.0 OK\r\n');
  return true;
}

it.each([
  ['451 2.0.0 Queued', unclear],
  ['250 5.0.0 Failed', unclear],
  ['250 3.0.0 Invalid class', unclear],
  ['250 2.1234.0 Invalid subject', unclear],
  ['250 2.00.0 Invalid subject', unclear],
  ['250 2.0. Incomplete code', unclear],
  ['451-4.3.0 Temporary\r\n451 4.4.0 Deferred', unclear],
  ['451-4.3.0 Temporary\r\n451 Deferred', unclear],
  ['451-Temporary\r\n451 4.3.0 Deferred', unclear],
  ['451 4.3.0 Deferred', temporaryRejection],
  ['250 2.0.0 Queued', accepted],
  ['550 5.1.1 Denied', permanentRejection],
  ['451-4.3.0 Temporary\r\n451 4.3.0 Deferred', temporaryRejection],
  ['250-2.0.0 Queued\r\n250 2.0.0 Ready', accepted],
  ['451 4.x.0 Deferred', unclear],
  ['451 4.3.0\tDeferred', unclear],
  ['451 Deferred', unclear],
  ['250', unclear],
  ['250-Queued by relay 5.0.0\r\n250 2026.12.1 relay build', unclear],
  ['250-2.0.0 Queued\r\n251 2.0.0 Forwarded', unclear],
] as const)('validates an enhanced final reply (%s)', async (reply, result) => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') peer.push(enhancedEhlo);
    else if (stage === 'dot') peer.push(`${reply}\r\n`);
    else return enhancedEnvelope(stage, peer);
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(result);
  expect(socket.dots).toBe(1);
});

it.each([
  ['451 2.0.0 Queued', unclearBeforeData],
  ['450 Deferred', unclearBeforeData],
  ['450 4.1.0 Deferred', temporaryRejection],
  ['550 5.1.1 Denied', permanentRejection],
] as const)('validates an enhanced RCPT reply (%s) before DATA', async (reply, result) => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') peer.push(enhancedEhlo);
    else if (stage === 'RCPT') peer.push(`${reply}\r\n`);
    else return enhancedEnvelope(stage, peer);
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(result);
  expect(socket.commands).toEqual(['EHLO', 'MAIL', 'RCPT']);
  expect(socket.dots).toBe(0);
});

it.each([
  ['250 5.0.0 relay build accepted', accepted],
  ['451 2.0.0 relay build busy', temporaryRejection],
  ['250-2.0.0 relay build\r\n250 Queued', accepted],
  ['250-Queued by relay 5.0.0\r\n250 2026.12.1 relay build', accepted],
  ['250-5.0.0 relay build\r\n251 Queued', unclear],
] as const)(
  'treats an unadvertised enhanced-looking final reply as text (%s)',
  async (reply, result) => {
    const socket = server((stage, peer) => {
      if (stage === 'EHLO') {
        peer.push('250-ENHANCEDSTATUSCODES\r\n250 X-ENHANCEDSTATUSCODES\r\n');
      } else if (stage === 'dot') peer.push(`${reply}\r\n`);
      else return false;
      return true;
    });
    await expect(new SmtpEmail(env).send(message)).resolves.toEqual(result);
    expect(socket.dots).toBe(1);
  },
);

it.each([
  [true, false, '250 5.0.0 relay build accepted', accepted],
  [false, true, '451 4.x.0 Deferred', unclear],
] as const)(
  'uses the post-STARTTLS enhanced status capability (before %s, after %s)',
  async (before, after, finalReply, result) => {
    const socket = server((stage, peer) => {
      if (before && stage === 'EHLO') {
        peer.push('250-fake.example.test\r\n250-ENHANCEDSTATUSCODES\r\n250 STARTTLS\r\n');
      } else if (before && stage === 'STARTTLS') peer.push('220 2.0.0 Ready\r\n');
      else return advertiseStartTls(stage, peer);
      return true;
    });
    const encrypted = new ServerSocket((stage, peer) => {
      if (after && stage === 'EHLO') peer.push(enhancedEhlo);
      else if (after && stage === 'AUTH') peer.push('235 2.7.0 Authenticated\r\n');
      else if (stage === 'dot') peer.push(`${finalReply}\r\n`);
      else return after && enhancedEnvelope(stage, peer);
      return true;
    });
    vi.spyOn(tls, 'connect').mockImplementation(() => {
      setImmediate(() => encrypted.emit('secureConnect'));
      return encrypted as unknown as tls.TLSSocket;
    });
    await expect(new SmtpEmail(startTlsEnv).send(message)).resolves.toEqual(result);
    expect(socket.commands).toEqual(['EHLO', 'STARTTLS']);
    expect(encrypted.commands).toEqual(['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']);
    expect(encrypted.dots).toBe(1);
  },
);

it('requires an enhanced code in a STARTTLS rejection after an advertising EHLO', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') {
      peer.push('250-fake.example.test\r\n250-ENHANCEDSTATUSCODES\r\n250 STARTTLS\r\n');
    } else if (stage === 'STARTTLS') peer.push('454 TLS unavailable\r\n');
    else return false;
    return true;
  });
  await expect(new SmtpEmail(startTlsEnv).send(message)).resolves.toEqual(unclearBeforeData);
  expect(socket.commands).toEqual(['EHLO', 'STARTTLS']);
  expect(socket.destroyed).toBe(true);
});

it('allows dotted text after falling back to HELO', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'greeting') peer.push('220 5.0.0 relay ready\r\n');
    else if (stage === 'EHLO') peer.push('502 4.0.0 unsupported\r\n');
    else if (stage === 'HELO') peer.push('250-5.0.0 relay ready\r\n250 ENHANCEDSTATUSCODES\r\n');
    else if (stage === 'dot') peer.push('250 5.0.0 relay build accepted\r\n');
    else return false;
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(accepted);
  expect(socket.commands).toEqual(['EHLO', 'HELO', 'MAIL', 'RCPT', 'DATA']);
  expect(socket.dots).toBe(1);
});

it('allows dotted text in a 354 reply even when enhanced status codes are advertised', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') peer.push(enhancedEhlo);
    else if (stage === 'DATA') peer.push('354-5.0.0 relay build\r\n354 Send message\r\n');
    else if (stage === 'dot') peer.push('250 2.0.0 Queued\r\n');
    else return enhancedEnvelope(stage, peer);
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(accepted);
  expect(socket.dots).toBe(1);
});

it.each(['RCPT', 'DATA', 'dot'] as const)('classifies a 421 shutdown at %s', async (at) => {
  const socket = server((stage, peer) => {
    if (stage !== at) return;
    peer.push('421 4.3.2 Shutting down\r\n');
    peer.push(null);
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(
    at === 'RCPT' ? temporaryRejection : unclear,
  );
  expect(socket.dots).toBe(at === 'dot' ? 1 : 0);
});

it('clears the EHLO rejection when HELO succeeds immediately before FIN', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'EHLO') peer.push('502 Unsupported\r\n');
    else if (stage === 'HELO') {
      peer.emit('data', Buffer.from('250 Ready\r\n'));
      peer.emit('end');
    } else return false;
    return true;
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual({
    status: 'not_accepted',
    retryable: true,
    reason: 'connection_failed',
  });
  expect(socket.commands).toEqual(['EHLO', 'HELO']);
});

const setupTimeout = { status: 'not_accepted', retryable: true, reason: 'timeout' };

it.each([
  ['complete 220', '220 Ready\r\n', {}, 50, accepted],
  ['complete 554', '554 Service unavailable\r\n', {}, 50, permanentRejection],
  ['partial greeting', '220-First line\r\n220 Ready', {}, 50, setupTimeout],
  ['invalid greeting', '250 Unexpected greeting\r\n', {}, 50, unclearBeforeData],
  ['overall deadline first', '220 Ready\r\n', { sendTimeoutMs: 25 }, 25, setupTimeout],
  ['setup deadline first', '220 Ready\r\n', { connectionTimeoutMs: 25 }, 25, setupTimeout],
] as const)(
  'classifies a buffered greeting when the timer fires before dispatch (%s)',
  async (_label, reply, timeouts, elapsed, result) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    const reached = barrier();
    const socket = server((stage) => {
      if (stage !== 'greeting') return;
      reached.resolve();
      return true;
    });
    const sent = new SmtpEmail(env, { greetingTimeoutMs: 50, ...timeouts }).send(message);
    await reached.promise;
    socket.emit('data', Buffer.from(reply));
    // A synchronous timer advance leaves the reply's scheduled immediate pending.
    vi.advanceTimersByTime(elapsed);
    expect(socket.commands).toEqual([]);
    await expect(sent).resolves.toEqual(result);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(socket.commands).toEqual(result === accepted ? ['EHLO', 'MAIL', 'RCPT', 'DATA'] : []);
    expect(socket.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('rejects an extra final reply split into separate chunks before dispatch', async () => {
  const socket = server((stage, peer) => {
    if (stage === 'dot') {
      peer.emit('data', Buffer.from('250 Queued\r\n'));
      peer.emit('data', Buffer.from('550 Extra\r\n'));
      return true;
    }
  });
  await expect(new SmtpEmail(env).send(message)).resolves.toEqual(unclear);
  expect(socket.dots).toBe(1);
});

it.each([
  'smtp://localhost:1025\n',
  'smtp://localhost:1025/path',
  'smtp://localhost:1025#fragment',
  'smtp://localhost:',
  'smtp://localhost:0',
  'smtp://localhost:65536',
  'smtp://user@localhost:1025',
  'smtp://user:%0D@localhost:1025',
  'http://localhost:1025',
])('rejects unsupported SMTP URL syntax (%#)', (SMTP_URL) => {
  expect(() => new SmtpEmail({ ...env, SMTP_URL })).toThrow('Invalid SMTP configuration');
});
