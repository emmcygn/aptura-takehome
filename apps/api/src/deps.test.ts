import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from '@aptura/domain';
import net, { type NetConnectOpts } from 'node:net';
import { finished } from 'node:stream/promises';
import { Duplex } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import { createDb, newId, type Tx } from '@aptura/db';
import { loadEnv } from '@aptura/config';
import { FakeESign, MemoryBlobStore } from '@aptura/ports';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { signUp } from './core/auth/service.js';
import { PgFakeStateStore } from './core/fake-providers/store.js';
import { claimDue } from './core/jobs/relay.js';
import { createDeps, createRuntimeDb } from './deps.js';
import { createTestApp } from './testing/app.js';
import { socketWithWireDeadline } from '../../../packages/db/src/wire-deadline.js';

const env = loadEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://test:test@database.test/test?sslmode=disable',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'test-bucket',
  SQS_QUEUE_URL: 'http://localhost:9324/test',
  SMTP_URL: 'smtp://localhost:1025',
  EMAIL_FROM: 'test@example.test',
  API_URL: 'http://localhost:4000',
  EXPERT_APP_URL: 'http://localhost:5173',
  OPS_APP_URL: 'http://localhost:5174',
  SESSION_SECRET: 'test session secret at least 32 characters',
  SEED_PASSWORD: 'test seed password',
});

function frame(type: string, body: Buffer | string): Buffer {
  const payload = Buffer.from(body);
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeUInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

class DatabaseSocket extends Duplex {
  readonly writes: Buffer[] = [];
  closeOnFinish = true;
  bufferWrites = false;
  setNoDelay() {}
  setKeepAlive() {}
  ref = vi.fn(() => this);
  unref = vi.fn(() => this);
  override _read() {}
  override _write(bytes: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(Buffer.from(bytes));
    if (!this.bufferWrites) done();
  }
  override _final(done: () => void) {
    done();
    if (this.closeOnFinish) this.destroy();
  }
  reply(...frames: Buffer[]) {
    const bytes = Buffer.concat(frames);
    if (!this.destroyed) this.emit('data', bytes);
  }
  start() {
    this.reply(frame('R', Buffer.alloc(4)), frame('K', Buffer.alloc(8)), frame('Z', 'I'));
  }
  complete(command: string, status = 'I') {
    this.reply(frame('C', command + '\0'), frame('Z', status));
  }
}

const sockets: DatabaseSocket[] = [];
const dbs: ReturnType<typeof createDeps>['db'][] = [];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function runtimeDb(service: 'api' | 'worker' = 'worker', url = env.DATABASE_URL) {
  const { db } = createDeps(service, { ...env, DATABASE_URL: url });
  dbs.push(db);
  return db;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.spyOn(net, 'connect').mockImplementation((options: NetConnectOpts | string) => {
    const socket = new DatabaseSocket();
    sockets.push(socket);
    if (typeof options !== 'string' && options.onread) {
      const { callback, buffer } = options.onread;
      socket.on('data', (bytes: Buffer) => {
        const target = typeof buffer === 'function' ? buffer() : buffer;
        target.set(bytes);
        Reflect.apply(callback, socket, [bytes.length, target]);
      });
    }
    process.nextTick(() => socket.emit('connect'));
    return socket as unknown as net.Socket;
  });
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(dbs.splice(0).map((db) => db.$client.end()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('uploads a fake signature to the blob store supplied to the test app', async () => {
  const db = createDb(env.DATABASE_URL);
  dbs.push(db);
  const blob = new MemoryBlobStore();
  // Stub persistence so this exercises the real PDF upload without PostgreSQL.
  vi.spyOn(PgFakeStateStore.prototype, 'get').mockResolvedValue({
    contractId: newId(),
    html: '<p>Test terms</p>',
    signer: { name: 'Test Signer', email: 'signer@example.test' },
    returnUrl: `${env.EXPERT_APP_URL}/onboarding`,
    status: 'sent',
  });
  vi.spyOn(PgFakeStateStore.prototype, 'reserveArtifact').mockResolvedValue(true);
  vi.spyOn(PgFakeStateStore.prototype, 'replace').mockResolvedValue(true);
  const { app, deps } = createTestApp(db, { env, ports: { blob } });
  try {
    const { esign } = deps.ports;
    if (!(esign instanceof FakeESign)) throw new Error('Expected the fake e-sign adapter');
    const { signedPdfKey } = await esign.resolve('fake-env-test', 'signed');
    if (signedPdfKey === undefined) throw new Error('Signature returned no PDF key');
    expect(await blob.head(signedPdfKey)).toMatchObject({ contentType: 'application/pdf' });
  } finally {
    await app.close();
  }
});

async function startConnection(index: number) {
  await tick();
  const socket = sockets[index]!;
  expect(socket.writes[0]?.readUInt32BE(4)).toBe(196608); // StartupMessage
  socket.start();
  await tick();
  return socket;
}

it('closes a claim stuck in Parse/Describe while a separate monitor connection stays usable', async () => {
  const db = runtimeDb();
  const monitor = createRuntimeDb(env.DATABASE_URL, 1);
  dbs.push(monitor);
  const claim = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
  expect(db.$client.options).toMatchObject({
    connect_timeout: 2,
    queue_timeout: 2,
    query_timeout: 4,
    cancel_timeout: 1,
    connection: { statement_timeout: '3000', idle_in_transaction_session_timeout: '5000' },
  });
  const broken = await startConnection(0);
  expect(broken.writes[1]?.toString('ascii')).toContain('WITH due AS MATERIALIZED');
  expect(broken.writes[1]?.at(-5)).toBe('H'.charCodeAt(0)); // Flush, no Execute or Sync

  await vi.advanceTimersByTimeAsync(5_100);
  expect(sockets).toHaveLength(1); // describe timeout sent no cancel request
  const sample = monitor.$client.unsafe('select 1');
  sample.execute();
  const healthy = await startConnection(1);
  healthy.complete('SELECT 0');
  await sample;

  // A notice is neither the description nor ReadyForQuery and cannot extend the deadline.
  broken.reply(frame('N', 'SNOTICE\0Mtest\0\0'));
  await vi.advanceTimersByTimeAsync(1_899);
  expect(broken.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(broken.destroyed).toBe(true);
  expect(await claim).toBeInstanceOf(Error);
  expect(healthy.destroyed).toBe(false);
  expect(broken.writes).toHaveLength(2); // no stale Bind/Execute
});

it.each(['begin', 'query', 'commit'] as const)(
  'closes a silent %s and recovers on a new socket without using the old transaction',
  async (phase) => {
    const db = runtimeDb('api');
    const body = vi.fn(async (tx: Tx) => {
      await tx.execute(sql.raw('update example set value = 1'));
    });
    const result = db.transaction(body).catch((error: unknown) => error);
    const socket = await startConnection(0);
    expect(socket.writes[1]?.toString()).toContain('begin');
    if (phase !== 'begin') {
      socket.complete('BEGIN', 'T');
      await tick();
      expect(socket.writes[2]?.toString()).toContain('update example');
    }
    if (phase === 'commit') {
      socket.complete('UPDATE 1', 'T');
      await tick();
      expect(socket.writes[3]?.toString()).toContain('commit');
    }
    await vi.advanceTimersByTimeAsync(5_100);
    const cancel = sockets[1]!;
    expect(cancel.writes[0]?.readUInt32BE(4)).toBe(80877102); // CancelRequest
    // Cancelling uses a different socket. Its ability to answer supplies no result.
    expect(cancel.destroyed).toBe(true);
    expect(socket.destroyed).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    const oldWrites = socket.writes.length;
    socket.reply(frame('C', 'COMMIT\0'), frame('Z', 'I'));
    await tick();
    expect(socket.writes).toHaveLength(oldWrites);
    expect(body).toHaveBeenCalledTimes(phase === 'begin' ? 0 : 1);

    const next = db.$client.unsafe('select 1').execute();
    const healthy = await startConnection(2);
    healthy.complete('SELECT 0');
    await next;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(healthy.destroyed).toBe(false); // no active work
    await db.$client.end({ timeout: 1 });
    expect(healthy.destroyed).toBe(true);
  },
);

it('drains repeated silent descriptions and recovers after a brief failed connect', async () => {
  const db = runtimeDb();
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
    const socket = await startConnection(attempt);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(socket.destroyed).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    expect(db.$client.stats.connections).toBe(0);
  }
  const unavailable = db.$client
    .unsafe('select 1')
    .execute()
    .catch((error: unknown) => error);
  await tick();
  sockets[3]!.destroy();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await unavailable).toBeInstanceOf(Error);
  const available = db.$client.unsafe('select 1').execute();
  const healthy = await startConnection(4);
  healthy.complete('SELECT 0');
  await available;
  expect(db.$client.stats.connections).toBe(1);
});

it('ends a pool during a silent description and does not reopen it', async () => {
  const db = runtimeDb();
  const result = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
  const socket = await startConnection(0);
  const ending = db.$client.end({ timeout: 1 });
  await vi.advanceTimersByTimeAsync(1_000);
  await ending;
  expect(socket.destroyed).toBe(true);
  expect(await result).toBeInstanceOf(Error);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(sockets).toHaveLength(1);
});

it('never sends Bind or Execute if a description arrives after query_timeout', async () => {
  const db = runtimeDb();
  const claim = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
  const socket = await startConnection(0);
  await vi.advanceTimersByTimeAsync(4_100);

  socket.reply(
    frame('1', ''),
    frame('t', Buffer.from([0, 3, 0, 0, 0, 23, 0, 0, 11, 134, 0, 0, 2, 189])),
    frame('n', ''),
  );
  await tick();
  expect(socket.writes.slice(2).map((bytes) => bytes.toString('ascii', 0, 1))).toEqual(['S']);
  // Sync's ReadyForQuery never arrives either. The original deadline still applies.
  await vi.advanceTimersByTimeAsync(2_900);
  expect(socket.destroyed).toBe(true);
  expect(await claim).toBeInstanceOf(Error);
});

it.each(['query', 'close'] as const)(
  'bounds TLS %s without disabling host verification',
  async (mode) => {
    const secure = new DatabaseSocket();
    const connectTls = vi
      .spyOn(tls, 'connect')
      .mockImplementation((options: tls.ConnectionOptions | number) => {
        if (typeof options === 'number') throw new Error('Expected TLS connection options');
        expect(options).toMatchObject({ host: 'database.test', servername: 'database.test' });
        expect(options.rejectUnauthorized).toBeUndefined();
        process.nextTick(() => secure.emit('secureConnect'));
        return secure as unknown as TLSSocket;
      });
    const url = new URL(env.DATABASE_URL);
    url.searchParams.set('sslmode', 'verify-full');
    const db = runtimeDb('worker', url.href);
    const pending =
      mode === 'query'
        ? claimDue(db, { limit: 1, leaseMs: 30_000 })
        : db.$client.unsafe('select 1').execute();
    const query = pending.catch((error: unknown) => error);
    await tick();
    const raw = sockets[0]!;
    sockets.push(secure);
    expect(raw.writes[0]?.readUInt32BE(4)).toBe(80877103); // SSLRequest
    raw.reply(Buffer.from('S'));
    await tick();
    expect(connectTls).toHaveBeenCalledOnce();
    expect(secure.writes[0]?.readUInt32BE(4)).toBe(196608);
    secure.start();
    await tick();
    expect(secure.writes[1]?.toString()).toContain(
      mode === 'query' ? 'WITH due AS MATERIALIZED' : 'select 1',
    );
    if (mode === 'query') {
      await vi.advanceTimersByTimeAsync(7_000);
      expect(secure.destroyed).toBe(true);
      expect(await query).toBeInstanceOf(Error);
    } else {
      secure.closeOnFinish = false;
      secure.complete('SELECT 0');
      expect(await query).toEqual([]);
      const ending = db.$client.end();
      await vi.advanceTimersByTimeAsync(999);
      expect(secure.writes.at(-1)).toEqual(frame('X', ''));
      expect(secure.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(secure.destroyed).toBe(true);
      await ending;
    }
  },
);

it('tracks fragmented replies and keeps a later pipelined description armed', async () => {
  const db = createRuntimeDb(env.DATABASE_URL, 1);
  dbs.push(db);
  const completed = vi.fn();
  const first = db.$client.unsafe('select 1').execute().then(completed, completed);
  const socket = await startConnection(0);
  const second = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
  await tick();
  expect(socket.writes[2]?.toString()).toContain('WITH due AS MATERIALIZED');
  await vi.advanceTimersByTimeAsync(500);
  socket.reply(frame('C', 'SELECT 0\0'));
  const ready = frame('Z', 'I');
  socket.reply(ready.subarray(0, 3));
  socket.reply(ready.subarray(3, 5));
  socket.reply(ready.subarray(5));
  await tick();
  expect(completed).toHaveBeenCalledExactlyOnceWith(expect.any(Array));
  await first;
  expect(db.$client.stats.connections).toBe(1);
  await vi.advanceTimersByTimeAsync(6_999);
  expect(socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.destroyed).toBe(true);
  expect(await second).toBeInstanceOf(Error);
});

it('destroys a custom socket whose TLS negotiation has stopped before startup', async () => {
  const url = new URL(env.DATABASE_URL);
  url.searchParams.set('sslmode', 'verify-full');
  const db = runtimeDb('api', url.href);
  const query = db.$client
    .unsafe('select 1')
    .execute()
    .catch((error: unknown) => error);
  await tick();
  const raw = sockets[0]!;
  expect(raw.writes[0]?.readUInt32BE(4)).toBe(80877103);
  const destroy = vi.spyOn(raw, 'destroy');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(raw.destroyed).toBe(true);
  expect(await query).toBeInstanceOf(Error);
  expect(destroy).toHaveBeenCalledOnce();
});

it('rejects late work on a lost reservation and keeps the pool usable', async () => {
  const db = createRuntimeDb(env.DATABASE_URL, 1);
  dbs.push(db);
  const lease = db.$client.reserve();
  const broken = await startConnection(0);
  const reserved = await lease;
  const stuck = reserved
    .unsafe('select $1::uuid', ['01936f3e-7b1a-7c3d-8e4f-0123456789ab'])
    .execute()
    .catch((error: unknown) => error);
  await tick();
  expect(broken.writes[1]?.toString()).toContain('select $1::uuid');
  await vi.advanceTimersByTimeAsync(7_000);
  expect(broken.destroyed).toBe(true);
  expect(await stuck).toBeInstanceOf(Error);
  await expect(reserved.unsafe('update example set value = 1')).rejects.toHaveProperty(
    'code',
    'CONNECTION_CLOSED',
  );
  reserved.release();
  expect(broken.writes).toHaveLength(2);

  const next = db.$client.unsafe('select 1').execute();
  const replacement = await startConnection(1);
  replacement.complete('SELECT 0');
  await next;
});

it('completes nine pipelined queries taking 850 ms each on one socket', async () => {
  const db = createRuntimeDb(env.DATABASE_URL, 1);
  dbs.push(db);
  const query = () => db.$client.unsafe('select 1').execute();
  const results = Promise.allSettled([query()]);
  const socket = await startConnection(0);
  const rest = Promise.allSettled(Array.from({ length: 8 }, query));
  await tick();
  expect(
    socket.writes
      .slice(1)
      .map((bytes) => bytes.toString())
      .join('')
      .match(/select 1/g),
  ).toHaveLength(9);

  for (let index = 0; index < 9; index++) {
    await vi.advanceTimersByTimeAsync(850);
    socket.complete('SELECT 0');
    await tick();
  }

  expect([...(await results), ...(await rest)].map(({ status }) => status)).toEqual(
    Array.from({ length: 9 }, () => 'fulfilled'),
  );
  expect(socket.destroyed).toBe(false);
  expect(db.$client.stats.connections).toBe(1);
  for (const control of sockets.slice(1)) {
    expect(control.writes[0]?.readUInt32BE(4)).toBe(80877102); // CancelRequest
  }
});

it('reclaims a one-slot pool when a retiring socket never closes', async () => {
  const url = new URL(env.DATABASE_URL);
  url.searchParams.set('max_lifetime', '1');
  const db = createRuntimeDb(url.href, 1);
  dbs.push(db);
  const first = db.$client.unsafe('select 1').execute();
  const retiring = await startConnection(0);
  retiring.closeOnFinish = false;
  retiring.complete('SELECT 0');
  await first;

  await vi.advanceTimersByTimeAsync(1_000);
  expect(retiring.writes.at(-1)).toEqual(frame('X', ''));
  const next = db.$client
    .unsafe('select 2')
    .execute()
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(999);
  expect(retiring.destroyed).toBe(false);
  expect(sockets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  if (retiring.destroyed) {
    const replacement = await startConnection(1);
    replacement.complete('SELECT 0');
    expect(replacement.destroyed).toBe(false);
  } else {
    // Let admission time out so a stranded slot reports its effect on the query.
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(await next).toEqual([]);
});

it('gives the next exchange its full allowance after two joined completions', async () => {
  const db = createDb(env.DATABASE_URL, { max: 1, wireTimeoutMs: 1_000 });
  dbs.push(db);
  const first = db.$client.unsafe('select 1').execute();
  const socket = await startConnection(0);
  const second = db.$client.unsafe('select 2').execute();
  const third = db.$client
    .unsafe('select 3')
    .execute()
    .catch((error: unknown) => error);
  const completed = Promise.all([first, second]);
  await tick();
  expect(Buffer.concat(socket.writes.slice(1)).toString()).toContain('select 3');
  const command = frame('C', 'SELECT 0\0');
  const ready = frame('Z', 'I');
  await vi.advanceTimersByTimeAsync(999);
  socket.reply(command, ready, command, ready);
  expect(await completed).toEqual([[], []]);

  await vi.advanceTimersByTimeAsync(998);
  socket.reply(frame('N', 'SNOTICE\0Mtest\0\0'), command, ready.subarray(0, 5));
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.destroyed).toBe(true);
  expect(await third).toMatchObject({ code: 'CONNECTION_CLOSED' });
});

it.each([999, 1_000])('handles a complete reply scheduled at %i ms', async (delay) => {
  const db = createDb(env.DATABASE_URL, { max: 1, wireTimeoutMs: 1_000 });
  dbs.push(db);
  // Schedule the server callback first so it wins a timer-order tie.
  setTimeout(() => sockets[0]!.complete('SELECT 0'), delay);
  const query = db.$client
    .unsafe('select 1')
    .execute()
    .catch((error: unknown) => error);
  const socket = await startConnection(0);
  await vi.advanceTimersByTimeAsync(1_000);
  if (delay < 1_000) {
    expect(await query).toEqual([]);
    expect(socket.destroyed).toBe(false);
  } else {
    expect(await query).toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(socket.destroyed).toBe(true);
  }
});

it('rejects a malformed ReadyForQuery instead of completing the exchange', async () => {
  const db = runtimeDb();
  const query = db.$client
    .unsafe('select 1')
    .execute()
    .catch((error: unknown) => error);
  const socket = await startConnection(0);
  socket.reply(frame('C', 'SELECT 0\0'), frame('Z', 'II'));
  expect(await query).toMatchObject({ code: 'CONNECTION_CLOSED' });
  expect(socket.destroyed).toBe(true);
});

it.each(['success', 'error'] as const)(
  'awaits the extended query ReadyForQuery after %s and Sync',
  async (outcome) => {
    const db = createDb(env.DATABASE_URL, { max: 1, wireTimeoutMs: 1_000 });
    dbs.push(db);
    const handled = vi.fn();
    const query = db.$client.unsafe('select $1::int', [1]).execute().then(handled, handled);
    const socket = await startConnection(0);
    expect(socket.writes.at(-1)?.at(-5)).toBe('H'.charCodeAt(0));
    await vi.advanceTimersByTimeAsync(800);
    if (outcome === 'success') {
      socket.reply(frame('1', ''), frame('t', Buffer.from([0, 1, 0, 0, 0, 23])), frame('n', ''));
    } else {
      socket.reply(frame('E', 'SERROR\0C42601\0Mtest\0\0'));
    }
    await tick();
    expect(socket.writes.at(-1)?.at(-5)).toBe('S'.charCodeAt(0));
    if (outcome === 'success') socket.reply(frame('2', ''), frame('C', 'SELECT 0\0'));
    await vi.advanceTimersByTimeAsync(199);
    expect(handled).not.toHaveBeenCalled();
    socket.reply(frame('Z', 'I'));
    await query;
    expect(handled).toHaveBeenCalledExactlyOnceWith(
      outcome === 'success' ? [] : expect.objectContaining({ code: '42601' }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.destroyed).toBe(false);
  },
);

it('bounds an unforced pool shutdown after its active query drains', async () => {
  const db = runtimeDb();
  const query = db.$client.unsafe('select 1').execute();
  const socket = await startConnection(0);
  socket.closeOnFinish = false;
  const ended = vi.fn();
  const ending = db.$client.end().then(ended);
  await vi.advanceTimersByTimeAsync(800);
  expect(socket.writes.at(-1)).not.toEqual(frame('X', ''));
  socket.complete('SELECT 0');
  await query;
  expect(socket.writes.at(-1)).toEqual(frame('X', ''));
  await vi.advanceTimersByTimeAsync(999);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.destroyed).toBe(true);
  await ending;
  expect(ended).toHaveBeenCalledOnce();
  expect(sockets).toEqual([socket]);
});

it('allows a socket to close cleanly and clears its watchdog', async () => {
  const db = runtimeDb();
  const query = db.$client.unsafe('select 1').execute();
  const socket = await startConnection(0);
  socket.closeOnFinish = false;
  const destroy = vi.spyOn(socket, 'destroy');
  socket.complete('SELECT 0');
  await query;
  const ending = db.$client.end();
  await vi.advanceTimersByTimeAsync(500);
  expect(socket.writableFinished).toBe(true);
  expect(destroy).not.toHaveBeenCalled();
  socket.push(null);
  await ending;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(destroy).toHaveBeenCalledOnce();
});

it('releases the pool on a transport error during graceful close', async () => {
  const db = runtimeDb();
  const baseline = vi.getTimerCount();
  const query = db.$client.unsafe('select 1').execute();
  const socket = await startConnection(0);
  socket.closeOnFinish = false;
  socket.complete('SELECT 0');
  await query;
  const ending = db.$client.end();
  await vi.advanceTimersByTimeAsync(500);
  socket.emit('error', new Error('test transport error'));
  await ending;
  await tick();
  expect(socket.destroyed).toBe(true);
  expect(vi.getTimerCount()).toBe(baseline);
  expect(db.$client.stats.connections).toBe(0);
});

async function watchTestSocket() {
  const db = runtimeDb();
  const watched = await socketWithWireDeadline(7_000)(db.$client.options, 'database.test', 5432);
  return { watched, socket: sockets[0]! };
}

it('bounds a peer half-close even while the writable side stays open', async () => {
  const { socket } = await watchTestSocket();
  socket.allowHalfOpen = true;
  socket.resume();
  socket.push(null);
  await tick();
  expect(socket.readableEnded).toBe(true);
  expect(socket.writableEnded).toBe(false);
  await vi.advanceTimersByTimeAsync(999);
  expect(socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.destroyed).toBe(true);
});

it.each(['timeout', 'destroy'] as const)(
  'handles repeated close calls with bytes still buffered (%s)',
  async (mode) => {
    const { socket, watched } = await watchTestSocket();
    const baseline = vi.getTimerCount();
    const destroy = vi.spyOn(socket, 'destroy');
    const onError = vi.fn();
    socket.on('error', onError);
    socket.start();
    socket.bufferWrites = true;
    watched.write(frame('Q', 'select 1\0'));
    watched.end(frame('X', ''));
    await vi.advanceTimersByTimeAsync(500);
    watched.end(frame('X', ''));
    expect(socket.writableFinished).toBe(false);
    expect(socket.writes).toEqual([frame('Q', 'select 1\0')]);
    if (mode === 'destroy') {
      watched.destroy();
      watched.destroy();
    } else {
      await vi.advanceTimersByTimeAsync(499);
      expect(destroy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await tick();
    expect(destroy).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(socket.writes).toEqual([frame('Q', 'select 1\0')]);
    expect(vi.getTimerCount()).toBe(baseline);
    expect(socket.listenerCount('data')).toBe(0);
    expect(socket.listenerCount('end')).toBe(0);
    expect(socket.listenerCount('finish')).toBe(0);
    expect(socket.listenerCount('close')).toBe(0);
  },
);

it('rejects a reserved address at the account service before doing work', async () => {
  const deps = createDeps('api', env);
  dbs.push(deps.db);
  const deadline = AbortSignal.abort(new Error('sign-up reached account work'));
  await expect(
    signUp(
      {
        ...deps,
        user: null,
        requestId: 'test',
        site: 'expert',
        wrongSite: false,
        deadline,
        http: { ip: '127.0.0.1', token: null, userAgent: null, setToken: vi.fn() },
      },
      {
        email: '  Claim@Erased.Invalid  ',
        fullName: 'Test Person',
        password: 'test password',
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
      },
    ),
  ).rejects.toMatchObject({ name: 'ZodError', issues: [{ path: ['email'] }] });
  expect(sockets).toHaveLength(0);
});

it('lets COPY FROM complete without leaving an idle deadline on the real driver', async () => {
  const db = createDb(env.DATABASE_URL, { max: 1, wireTimeoutMs: 1_000 });
  dbs.push(db);
  const copy = db.$client.unsafe('copy example from stdin').writable();
  const socket = await startConnection(0);
  socket.reply(frame('G', Buffer.from([0, 0, 1, 0, 0])));
  const stream = await copy;
  const done = finished(stream);
  stream.end('copy payload\n');
  await tick();
  const written = Buffer.concat(socket.writes.slice(2));
  expect(written.includes(frame('d', 'copy payload\n'))).toBe(true);
  expect(written.includes(frame('c', ''))).toBe(true);
  socket.complete('COPY 1');
  await done;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(socket.destroyed).toBe(false);

  const next = db.$client.unsafe('select 1').execute();
  await tick();
  socket.complete('SELECT 0');
  await expect(next).resolves.toEqual([]);
});

it.each([true, false])(
  'matches driver socket liveness during retirement (unref_sockets=%s)',
  async (unref) => {
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const url = new URL(env.DATABASE_URL);
    url.searchParams.set('max_lifetime', '1');
    url.searchParams.set('fetch_types', 'false');
    const db = createRuntimeDb(url.href, 1);
    db.$client.options.unref_sockets = unref;
    dbs.push(db);
    const query = db.$client.unsafe('select 1').execute();
    const socket = await startConnection(0);
    socket.closeOnFinish = false;
    socket.complete('SELECT 0');
    await query;
    expect(socket.unref.mock.calls.length > 0).toBe(unref);

    timeout.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.writes.at(-1)).toEqual(frame('X', ''));
    const close = timeout.mock.results.find((_, i) => timeout.mock.calls[i]?.[1] === 1_000);
    expect(close?.value.hasRef()).toBe(!unref);
    await vi.advanceTimersByTimeAsync(999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
  },
);

it('updates the close timer when a closing socket is unreferenced or referenced again', async () => {
  const { socket, watched } = await watchTestSocket();
  socket.closeOnFinish = false;
  const timeout = vi.spyOn(globalThis, 'setTimeout');
  watched.end();
  const timer = timeout.mock.results.at(-1)?.value;
  expect(timer?.hasRef()).toBe(true);
  if (!('unref' in watched) || typeof watched.unref !== 'function')
    throw new Error('Missing unref');
  watched.unref();
  expect(timer?.hasRef()).toBe(false);
  if (!('ref' in watched) || typeof watched.ref !== 'function') throw new Error('Missing ref');
  watched.ref();
  expect(timer?.hasRef()).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(socket.destroyed).toBe(true);
});

it.each(['c', 'f'])(
  'ignores split COPY continuation frames after the query starts (%s)',
  async (end) => {
    const { socket, watched } = await watchTestSocket();
    socket.start();
    watched.write(frame('Q', 'copy example from stdin\0'));
    await vi.advanceTimersByTimeAsync(6_999);
    const data = frame('d', 'some bytes');
    watched.write(data.subarray(0, 1));
    watched.write(data.subarray(1));
    watched.write(frame(end, end === 'f' ? 'copy failed\0' : ''));
    if (end === 'f') socket.reply(frame('E', 'SERROR\0C57014\0Mtest\0\0'), frame('Z', 'I'));
    else socket.complete('COPY 1');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(socket.destroyed).toBe(false);

    watched.write(frame('Q', 'copy example from stdin\0'));
    await vi.advanceTimersByTimeAsync(6_999);
    watched.write(frame('d', 'more bytes'));
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
  },
);
