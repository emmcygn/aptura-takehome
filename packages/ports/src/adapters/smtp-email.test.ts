import { EventEmitter, once } from 'node:events';
import SMTPTransport from 'nodemailer/lib/smtp-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SmtpEmail } from './smtp-email.js';

const env = {
  SMTP_URL: 'smtp://login:secret@localhost:1025',
  EMAIL_FROM: 'Aptura <from@example.test>',
};
const message = {
  to: 'private@example.test',
  subject: 'Private subject',
  text: 'Private text',
  html: '<p>Private HTML</p>',
  messageId: '<trace.id@example.test>',
};
const privateReply = 'private@example.test Private subject Private text login secret';
const success = {
  envelope: { from: 'from@example.test', to: [message.to] },
  messageId: message.messageId,
  accepted: [message.to],
  rejected: [],
  envelopeTime: 1,
  messageTime: 1,
  messageSize: 100,
  response: '250 ' + privateReply,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SMTP email results without sockets', () => {
  it('returns only acceptance and preserves the message ID and MIME body', async () => {
    const transport = vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation((mail, done) => {
      expect(mail.message.messageId()).toBe(message.messageId);
      const stream = mail.message.createReadStream();
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const wire = Buffer.concat(chunks).toString();
        expect(wire).toContain('Message-ID: ' + message.messageId);
        expect(wire).toContain('Private text\r\nBcc: body@example.test');
        done(null, success);
      });
    });
    const email = new SmtpEmail(env);
    await expect(
      email.send({ ...message, text: message.text + '\r\nBcc: body@example.test' }),
    ).resolves.toEqual({ status: 'accepted' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each([
    ['EPROTOCOL', 'CONN', 554, false, false],
    ['EPROTOCOL', 'HELO', 450, false, true],
    ['ETLS', 'STARTTLS', 454, false, true],
    ['EAUTH', 'AUTH PLAIN', 535, false, false],
    ['EENVELOPE', 'MAIL FROM', 550, false, false],
    ['EENVELOPE', 'RCPT TO', 450, false, true],
    ['EENVELOPE', 'DATA', 554, false, false],
    ['EMESSAGE', 'DATA', 451, true, true],
    ['EMESSAGE', 'DATA', 550, true, false],
  ] as const)(
    'maps a rejection at %s %s (%i)',
    async (code, command, responseCode, data, retryable) => {
      const err = Object.assign(new Error(privateReply), {
        code,
        command,
        responseCode,
        response: responseCode + ' ' + privateReply,
      });
      vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation((mail, done) => {
        if (data) {
          mail.message
            .createReadStream()
            .resume()
            .once('end', () => done(err, success));
        } else {
          done(err, success);
        }
      });
      await expect(new SmtpEmail(env).send(message)).resolves.toEqual({
        status: 'not_accepted',
        retryable,
        reason: 'smtp_rejected',
      });
    },
  );

  it.each([
    ['ESOCKET', false, 'not_accepted', true, 'connection_failed'],
    ['ECONNECTION', true, 'unknown', false, 'connection_failed'],
    ['ETIMEDOUT', false, 'not_accepted', true, 'timeout'],
    ['ETIMEDOUT', true, 'unknown', false, 'timeout'],
    ['EPROTOCOL', true, 'unknown', false, 'smtp_failure'],
  ] as const)('maps %s with DATA started=%s', async (code, data, status, retryable, reason) => {
    const err = Object.assign(new Error(privateReply), { code, command: 'CONN' });
    vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation((mail, done) => {
      if (data) {
        mail.message
          .createReadStream()
          .resume()
          .once('end', () => done(err, success));
      } else {
        done(err, success);
      }
    });
    await expect(new SmtpEmail(env).send(message)).resolves.toEqual({ status, retryable, reason });
  });

  it('treats a positive reply before the message stream finishes as unknown', async () => {
    vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation((_mail, done) => {
      done(null, success);
    });
    await expect(new SmtpEmail(env).send(message)).resolves.toEqual({
      status: 'unknown',
      retryable: false,
      reason: 'smtp_failure',
    });
  });

  it('uses configured stage timeouts even if the URL supplies different limits', async () => {
    vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation(function (
      this: SMTPTransport,
      mail,
      done,
    ) {
      expect(this.options).toMatchObject({
        connectionTimeout: 101,
        greetingTimeout: 102,
        socketTimeout: 103,
        socketCloseTimeout: 0,
        logger: false,
      });
      mail.message
        .createReadStream()
        .resume()
        .once('end', () => done(null, success));
    });
    const email = new SmtpEmail(
      { ...env, SMTP_URL: env.SMTP_URL + '?connectionTimeout=999&logger=true&pool=true' },
      { connectionTimeoutMs: 101, greetingTimeoutMs: 102, socketTimeoutMs: 103 },
    );
    await expect(email.send(message)).resolves.toEqual({ status: 'accepted' });
  });

  it.each([false, true])(
    'aborts a stalled send with DATA started=%s and leaves a concurrent send alone',
    async (dataStarted) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const aborted = vi.fn();
      const progress = new EventEmitter();
      const ready = once(progress, 'dataReady');
      vi.spyOn(SMTPTransport.prototype, 'send').mockImplementation((mail, done) => {
        const { signal } = mail.data;
        if (mail.data.subject === 'concurrent') {
          mail.message
            .createReadStream()
            .resume()
            .once('end', () => done(null, success));
          return;
        }
        if (dataStarted) {
          mail.message
            .createReadStream()
            .resume()
            .once('end', () => progress.emit('dataReady'));
        } else {
          progress.emit('dataReady');
        }
        if (!signal) {
          done(null, success);
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            aborted();
            done(Object.assign(new Error(privateReply), { code: 'EABORT' }), success);
            setTimeout(() => done(null, success), 5);
          },
          { once: true },
        );
      });
      const email = new SmtpEmail(env, { sendTimeoutMs: 20 });
      const slow = email.send(message);
      await expect(email.send({ ...message, subject: 'concurrent' })).resolves.toEqual({
        status: 'accepted',
      });
      await ready;
      await vi.advanceTimersByTimeAsync(25);
      await expect(slow).resolves.toEqual({
        status: dataStarted ? 'unknown' : 'not_accepted',
        retryable: !dataStarted,
        reason: 'timeout',
      });
      expect(aborted).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
