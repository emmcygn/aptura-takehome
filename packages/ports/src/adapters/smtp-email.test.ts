import dns from 'node:dns';
import net from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { SmtpEmail } from './smtp-email.js';

const env = {
  NODE_ENV: 'test',
  SMTP_URL: 'smtp://resolver.example.test:587',
  EMAIL_FROM: 'from@example.test',
} as const;
const message = {
  to: 'recipient@example.test',
  subject: 'Hello',
  text: 'Hello',
  html: '<p>Hello</p>',
};
const timeouts = { connectionTimeoutMs: 1_000, sendTimeoutMs: 5_000 };
const retryableTimeout = { status: 'not_accepted', retryable: true, reason: 'timeout' };

type Lookup = (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;

function holdLookup(): Lookup[] {
  // The baseline tries a Resolver before falling back to lookup.
  function noRecords(...args: unknown[]): void {
    const callback = args.at(-1) as (error: NodeJS.ErrnoException, addresses: string[]) => void;
    callback(Object.assign(new Error('private resolution details'), { code: 'ENODATA' }), []);
  }
  vi.spyOn(dns.Resolver.prototype, 'resolve4').mockImplementation(noRecords);
  vi.spyOn(dns.Resolver.prototype, 'resolve6').mockImplementation(noRecords);
  const callbacks: Lookup[] = [];
  vi.spyOn(dns, 'lookup').mockImplementation((...args: unknown[]) => {
    callbacks.push(args.at(-1) as Lookup);
  });
  return callbacks;
}

function neverDial() {
  return vi.spyOn(net, 'connect').mockImplementation(() => {
    throw new Error('Unexpected dial');
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  ['ENOTFOUND', false],
  ['EAI_AGAIN', true],
  ['EUNCLASSIFIED', false],
] as const)('classifies %s without exposing the hostname', async (code, retryable) => {
  const callbacks = holdLookup();
  const dial = neverDial();
  const sent = new SmtpEmail(env).send(message);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(callbacks).toHaveLength(1);
  callbacks.shift()?.(Object.assign(new Error('private hostname'), { code }), []);
  await expect(sent).resolves.toEqual({
    status: 'not_accepted',
    retryable,
    reason: 'connection_failed',
  });
  expect(dial).not.toHaveBeenCalled();
});

it.each([
  [Object.assign(new Error('private socket details'), { code: 'ECONNREFUSED' }), true],
  [
    Object.assign(new Error('private nested details'), {
      code: 'ESOCKET',
      originalCode: 'CERT_HAS_EXPIRED',
    }),
    false,
  ],
  [
    Object.assign(
      new Error('private cause', {
        cause: Object.assign(new Error('private'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      }),
      { code: 'ECONNRESET' },
    ),
    false,
  ],
  [
    new AggregateError([
      Object.assign(new Error('private'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('private'), { code: 'EHOSTUNREACH' }),
    ]),
    true,
  ],
  [
    new AggregateError([
      Object.assign(new Error('private'), { code: 'ECONNREFUSED' }),
      new Error('No known code'),
    ]),
    false,
  ],
] as const)('retries only proven temporary socket errors (%#)', async (error, retryable) => {
  const dial = vi.spyOn(net, 'connect').mockImplementation(() => {
    const socket = new net.Socket();
    setImmediate(() => socket.emit('error', error));
    return socket;
  });
  await expect(
    new SmtpEmail({ ...env, SMTP_URL: 'smtp://127.0.0.1' }).send(message),
  ).resolves.toEqual({
    status: 'not_accepted',
    retryable,
    reason: 'connection_failed',
  });
  expect(dial).toHaveBeenCalledOnce();
});

it.each([null, Object.assign(new Error('private DNS failure'), { code: 'ENOTFOUND' })])(
  'ignores a DNS callback after the setup deadline (%#)',
  async (error) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const callbacks = holdLookup();
    const dial = neverDial();
    const sent = new SmtpEmail(env, timeouts).send(message);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(callbacks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(timeouts.connectionTimeoutMs);
    await expect(sent).resolves.toEqual(retryableTimeout);
    callbacks.shift()?.(error, [{ address: '192.0.2.1', family: 4 }]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(dial).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('bounds unresolved DNS work across deadlines and releases a slot only when lookup completes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const callbacks = holdLookup();
  const dial = neverDial();
  const email = new SmtpEmail(env, timeouts);
  const sends = Array.from({ length: 9 }, () => email.send(message));
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(callbacks).toHaveLength(8);
    const capacity = { status: 'not_accepted', retryable: true, reason: 'connection_failed' };
    await expect(sends.at(-1)).resolves.toEqual(capacity);
    await vi.advanceTimersByTimeAsync(timeouts.connectionTimeoutMs);
    expect(await Promise.all(sends.slice(0, 8))).toEqual(
      Array.from({ length: 8 }, () => retryableTimeout),
    );
    await expect(email.send(message)).resolves.toEqual(capacity);
    callbacks.shift()?.(null, [{ address: '192.0.2.1', family: 4 }]);
    const next = email.send(message);
    expect(callbacks).toHaveLength(8);
    callbacks.pop()?.(Object.assign(new Error('private'), { code: 'ENOTFOUND' }), []);
    await expect(next).resolves.toEqual({
      status: 'not_accepted',
      retryable: false,
      reason: 'connection_failed',
    });
    expect(dial).not.toHaveBeenCalled();
  } finally {
    for (const callback of callbacks) callback(null, []);
  }
});

it('destroys a TCP connection still dialing when the setup deadline expires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const socket = new net.Socket();
  const dial = vi.spyOn(net, 'connect').mockReturnValue(socket);
  const sent = new SmtpEmail({ ...env, SMTP_URL: 'smtp://127.0.0.1' }, timeouts).send(message);
  expect(dial).toHaveBeenCalledOnce();
  expect(socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(timeouts.connectionTimeoutMs);
  await expect(sent).resolves.toEqual(retryableTimeout);
  expect(socket.destroyed).toBe(true);
  socket.emit('connect');
  expect(vi.getTimerCount()).toBe(0);
});
