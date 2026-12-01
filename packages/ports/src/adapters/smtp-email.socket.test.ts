import { once } from 'node:events';
import net, { createServer, type Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { SmtpEmail, type SmtpEmailTimeouts } from './smtp-email.js';

const replies = {
  greeting: '220 smtp.example.test SMTP ready',
  EHLO: '250-smtp.example.test\r\n250-PIPELINING\r\n250 AUTH PLAIN',
  HELO: '250 smtp.example.test',
  STARTTLS: '220 Ready to start TLS',
  AUTH: '235 Authenticated',
  MAIL: '250 Sender accepted',
  RCPT: '250 Recipient accepted',
  DATA: '354 Send data',
  end: '250 Queued',
} as const;
type Stage = keyof typeof replies;
type Reply = (stage: Stage, socket: Socket, wire?: string) => boolean | void;
interface Harness {
  client: SmtpEmail;
  received: string[];
  clientSockets: Socket[];
}

const subject = 'Stall after DATA';
const message = {
  to: 'person@example.test',
  subject,
  text: 'Hello there',
  html: '<p>Hello there</p>',
  messageId: '<fixed@example.test>',
};
const unclear = { status: 'unknown', retryable: false, reason: 'smtp_failure' };

async function withSmtp(
  reply: Reply,
  run: (harness: Harness) => Promise<void>,
  timeouts: SmtpEmailTimeouts = {},
  startTls = false,
): Promise<void> {
  const peers = new Set<Socket>();
  const clientSockets: Socket[] = [];
  const received: string[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    peers.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => peers.delete(socket));
    let buffered = '';
    let data: string[] | undefined;
    function respond(stage: Stage, wire?: string): void {
      if (reply(stage, socket, wire)) return;
      const line =
        stage === 'EHLO' && startTls ? '250-smtp.example.test\r\n250 STARTTLS' : replies[stage];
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
        const command = line.split(' ')[0];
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

  const connect = net.connect;
  const dial = vi.spyOn(net, 'connect').mockImplementation((...args: unknown[]) => {
    const socket: Socket = Reflect.apply(connect, net, args);
    clientSockets.push(socket);
    return socket;
  });
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test SMTP address');
    const client = new SmtpEmail(
      {
        NODE_ENV: startTls ? 'production' : 'test',
        SMTP_URL: `smtp://user:secret@127.0.0.1:${address.port}`,
        EMAIL_FROM: 'Aptura <from@example.test>',
      },
      { ...timeouts },
    );
    await run({ client, received, clientSockets });
  } finally {
    vi.useRealTimers();
    dial.mockRestore();
    for (const socket of peers) socket.destroy();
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
  ] as const)(
    'classifies the %s rejection %i even if the peer closes',
    async (rejectStage, code) => {
      await withSmtp(
        (stage, socket) => {
          if (rejectStage === 'HELO' && stage === 'EHLO') {
            socket.write('500 Try HELO\r\n');
            return true;
          }
          if (stage === rejectStage) {
            socket.end(`${code} SMTP reply\r\n`);
            return true;
          }
        },
        async ({ client, clientSockets }) => {
          await expect(client.send(message)).resolves.toEqual({
            status: 'not_accepted',
            retryable: code < 500,
            reason: 'smtp_rejected',
          });
          expect(clientSockets.map((socket) => socket.destroyed)).toEqual([true]);
        },
        {},
        rejectStage === 'STARTTLS',
      );
    },
  );

  it.each(['greeting', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'end'] as const)(
    'handles connection loss at %s',
    async (dropAt) => {
      await withSmtp(
        (stage, socket) => {
          if (stage === dropAt) {
            socket.destroy();
            return true;
          }
        },
        async ({ client, received, clientSockets }) => {
          const uncertain = dropAt === 'DATA' || dropAt === 'end';
          await expect(client.send(message)).resolves.toEqual({
            status: uncertain ? 'unknown' : 'not_accepted',
            retryable: !uncertain,
            reason: 'connection_failed',
          });
          expect(received).toHaveLength(dropAt === 'end' ? 1 : 0);
          expect(clientSockets.map((socket) => socket.destroyed)).toEqual([true]);
        },
      );
    },
  );

  it('treats a split mixed final reply as unknown after the server received the dot', async () => {
    await withSmtp(
      (stage, socket) => {
        if (stage === 'end') {
          socket.write('451-Temporary failure\r\n', () => socket.write('250 Queued\r\n'));
          return true;
        }
      },
      async ({ client, received }) => {
        await expect(client.send(message)).resolves.toEqual(unclear);
        expect(received).toHaveLength(1);
      },
    );
  });

  it.each([450, 550])('never finishes empty DATA after a pipelined RCPT %i', async (code) => {
    const data = vi.fn();
    await withSmtp(
      (stage, socket) => {
        if (stage === 'DATA') data();
        if (stage === 'RCPT') {
          socket.write(`${code} Recipient denied\r\n`);
          return true;
        }
      },
      async ({ client, received }) => {
        await expect(client.send(message)).resolves.toEqual({
          status: 'not_accepted',
          retryable: code === 450,
          reason: 'smtp_rejected',
        });
        expect({ dataCommands: data.mock.calls.length, messages: received }).toEqual({
          dataCommands: 0,
          messages: [],
        });
      },
    );
  });

  it('closes only the stalled SMTP connection at the overall deadline', async () => {
    let reached!: (socket: Socket) => void;
    const atDot = new Promise<Socket>((resolve) => {
      reached = resolve;
    });
    await withSmtp(
      (stage, socket, wire) => {
        if (stage === 'end' && wire?.includes('Subject: ' + subject)) {
          reached(socket);
          return true;
        }
      },
      async ({ client, received, clientSockets }) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const sends = [
          client.send(message),
          client.send({ ...message, subject: 'Concurrent A' }),
          client.send({ ...message, subject: 'Concurrent B' }),
        ];
        const peer = await atDot;
        expect(await Promise.all(sends.slice(1))).toEqual([
          { status: 'accepted' },
          { status: 'accepted' },
        ]);
        expect(clientSockets.map((socket) => socket.destroyed)).toEqual([false, true, true]);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(sends[0]).resolves.toEqual({
          status: 'unknown',
          retryable: false,
          reason: 'timeout',
        });
        // The real client sockets must already be destroyed while the peer can still write.
        expect(clientSockets.map((socket) => socket.destroyed)).toEqual([true, true, true]);
        expect(peer.writableEnded).toBe(false);
        peer.write('250 Late acceptance\r\n');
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
        expect(clientSockets.map((socket) => socket.destroyed)).toEqual([true, true, true, true]);
      },
      { sendTimeoutMs: 1_000 },
    );
  }, 10_000);
});
