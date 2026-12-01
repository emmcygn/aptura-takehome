import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { SmtpEmail, type SmtpEmailTimeouts } from './smtp-email.js';

type Stage = 'greeting' | 'EHLO' | 'HELO' | 'STARTTLS' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'end';
type Reply = (stage: Stage, socket: Socket, wire?: string) => boolean | void;

const replies: Record<Stage, string> = {
  greeting: '220 smtp.example.test',
  EHLO: '250-smtp.example.test\r\n250-STARTTLS\r\n250 AUTH PLAIN',
  HELO: '250 smtp.example.test',
  STARTTLS: '454 TLS unavailable',
  AUTH: '235 Authenticated',
  MAIL: '250 Sender OK',
  RCPT: '250 Recipient OK',
  DATA: '354 End message with dot',
  end: '250 Queued',
};
const subject = 'Contract subject';
const message = {
  to: 'person@example.test',
  subject,
  text: 'Hello there',
  html: '<p>Hello there</p>',
  messageId: '<fixed@example.test>',
};

async function expectConnectionsClosed(closed: Promise<void>[], count: number): Promise<void> {
  expect(closed).toHaveLength(count);
  const controller = new AbortController();
  try {
    await Promise.race([
      Promise.all(closed),
      delay(750, undefined, { signal: controller.signal }).then(() => {
        throw new Error('SMTP client did not close its connection');
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function withSmtp(
  reply: Reply,
  run: (client: SmtpEmail, received: string[], closed: Promise<void>[]) => Promise<void>,
  timeouts: SmtpEmailTimeouts = {},
  startTls = false,
): Promise<void> {
  const sockets = new Set<Socket>();
  const received: string[] = [];
  const closed: Promise<void>[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    // Observe the client ending its side even though this server keeps its side open.
    closed.push(
      new Promise((resolve) => {
        socket.once('end', resolve);
        socket.once('close', resolve);
      }),
    );
    socket.once('close', () => sockets.delete(socket));
    let buffered = '';
    let data: string[] | undefined;

    function respond(stage: Stage, wire?: string): void {
      if (reply(stage, socket, wire)) return;
      const line =
        stage === 'EHLO' && !startTls ? '250-smtp.example.test\r\n250 AUTH PLAIN' : replies[stage];
      socket.write(line + '\r\n');
    }

    socket.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      for (let end = buffered.indexOf('\r\n'); end >= 0; end = buffered.indexOf('\r\n')) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (data) {
          if (line === '.') {
            const wire = data.join('\r\n');
            received.push(wire);
            data = undefined;
            respond('end', wire);
          } else {
            data.push(line);
          }
          continue;
        }

        const command = line.split(' ')[0]?.toUpperCase();
        switch (command) {
          case 'EHLO':
          case 'HELO':
          case 'STARTTLS':
          case 'AUTH':
          case 'MAIL':
          case 'RCPT':
            respond(command);
            break;
          case 'DATA':
            data = [];
            respond('DATA');
            break;
          default:
            socket.destroy();
        }
      }
    });
    respond('greeting');
  });

  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test SMTP address');
    const client = new SmtpEmail(
      {
        SMTP_URL: `smtp://user:secret@127.0.0.1:${address.port}`,
        EMAIL_FROM: 'Aptura <from@example.test>',
      },
      {
        connectionTimeoutMs: 750,
        greetingTimeoutMs: 500,
        socketTimeoutMs: 500,
        sendTimeoutMs: 1_000,
        ...timeouts,
      },
    );
    await run(client, received, closed);
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('SMTP over loopback', () => {
  it.each([
    ['greeting', 554],
    ['HELO', 450],
    ['STARTTLS', 454],
    ['AUTH', 535],
    ['MAIL', 550],
    ['RCPT', 450],
    ['DATA', 554],
    ['end', 451],
    ['end', 550],
  ] as const)('classifies the %s rejection %i', async (rejectStage, code) => {
    await withSmtp(
      (stage, socket) => {
        if (rejectStage === 'HELO' && stage === 'EHLO') {
          socket.write('500 Try HELO\r\n');
          return true;
        }
        if (stage === rejectStage) {
          socket.write(`${code} private SMTP reply\r\n`);
          return true;
        }
      },
      async (client) => {
        await expect(client.send(message)).resolves.toEqual({
          status: 'not_accepted',
          retryable: code < 500,
          reason: 'smtp_rejected',
        });
      },
      {},
      rejectStage === 'STARTTLS',
    );
  });

  it.each(['DATA', 'end'] as const)('handles connection loss at %s', async (dropAt) => {
    await withSmtp(
      (stage, socket) => {
        if (stage === dropAt) {
          socket.destroy();
          return true;
        }
      },
      async (client, received) => {
        await expect(client.send(message)).resolves.toEqual({
          status: dropAt === 'DATA' ? 'not_accepted' : 'unknown',
          retryable: dropAt === 'DATA',
          reason: 'connection_failed',
        });
        expect(received).toHaveLength(dropAt === 'DATA' ? 0 : 1);
      },
    );
  });

  it.each([
    ['greeting', { greetingTimeoutMs: 50 }],
    ['MAIL', { socketTimeoutMs: 50 }],
  ] as const)('times out when the server stays silent at %s', async (stallAt, timeouts) => {
    await withSmtp(
      (stage) => stage === stallAt,
      async (client, _received, closed) => {
        await expect(client.send(message)).resolves.toEqual({
          status: 'not_accepted',
          retryable: true,
          reason: 'timeout',
        });
        await expectConnectionsClosed(closed, 1);
      },
      timeouts,
    );
  });

  it('closes only the stalled SMTP connection at the overall deadline', async () => {
    let lateReply: Promise<void> | undefined;
    await withSmtp(
      (stage, socket, wire) => {
        if (stage === 'end' && wire?.includes('Subject: ' + subject)) {
          lateReply = delay(200).then(() => {
            socket.write('250 Late acceptance\r\n');
          });
          return true;
        }
      },
      async (client, received, closed) => {
        const sends = [
          client.send(message),
          client.send({ ...message, subject: 'Concurrent A' }),
          client.send({ ...message, subject: 'Concurrent B' }),
        ];
        expect(await Promise.all(sends)).toEqual([
          { status: 'unknown', retryable: false, reason: 'timeout' },
          { status: 'accepted' },
          { status: 'accepted' },
        ]);
        await expectConnectionsClosed(closed, 3);
        expect(lateReply).toBeDefined();
        await lateReply;
        expect(received).toHaveLength(3);
        expect(received).toEqual(
          expect.arrayContaining([
            expect.stringContaining('Message-ID: ' + message.messageId),
            expect.stringContaining('Subject: Concurrent A'),
            expect.stringContaining('Subject: Concurrent B'),
          ]),
        );
        await expect(client.send({ ...message, subject: 'Later' })).resolves.toEqual({
          status: 'accepted',
        });
        await expectConnectionsClosed(closed, 4);
      },
      { sendTimeoutMs: 125 },
    );
  });
});
