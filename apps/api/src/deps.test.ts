import net, { type NetConnectOpts } from 'node:net';
import { Duplex } from 'node:stream';
import tls, { type TLSSocket } from 'node:tls';
import type { Tx } from '@aptura/db';
import { loadEnv } from '@aptura/config';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claimDue } from './core/jobs/relay.js';
import { createDeps, createRuntimeDb } from './deps.js';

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
  setNoDelay() {}
  setKeepAlive() {}
  ref() {}
  unref() {}
  override _read() {}
  override _write(bytes: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(Buffer.from(bytes));
    done();
  }
  override _final(done: () => void) {
    done();
    this.destroy();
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

it('watches the negotiated TLS socket without disabling host verification', async () => {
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
  const claim = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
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
  expect(secure.writes[1]?.toString()).toContain('WITH due AS MATERIALIZED');
  await vi.advanceTimersByTimeAsync(7_000);
  expect(secure.destroyed).toBe(true);
  expect(await claim).toBeInstanceOf(Error);
});

it('tracks fragmented replies and keeps a later pipelined description armed', async () => {
  const db = createRuntimeDb(env.DATABASE_URL, 1);
  dbs.push(db);
  const completed = vi.fn();
  const first = db.$client.unsafe('select 1').execute().then(completed, completed);
  const socket = await startConnection(0);
  const second = claimDue(db, { limit: 1, leaseMs: 30_000 }).catch((error: unknown) => error);
  await tick();
  expect(socket.writes[2]?.toString()).toContain('WITH due AS MATERIALIZED');
  socket.reply(frame('C', 'SELECT 0\0'));
  const ready = frame('Z', 'I');
  socket.reply(ready.subarray(0, 3));
  socket.reply(ready.subarray(3, 5));
  socket.reply(ready.subarray(5));
  await tick();
  expect(completed).toHaveBeenCalledExactlyOnceWith(expect.any(Array));
  await first;
  expect(db.$client.stats.connections).toBe(1);
  await vi.advanceTimersByTimeAsync(7_000);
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
  await vi.advanceTimersByTimeAsync(2_000);
  expect(raw.destroyed).toBe(true);
  expect(await query).toBeInstanceOf(Error);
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
