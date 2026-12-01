import { EventEmitter, once } from 'node:events';
import net, { type Socket } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import type postgres from 'postgres';

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const QUERY = 'Q'.charCodeAt(0);
const COPY_DATA = 'd'.charCodeAt(0);
const COPY_DONE = 'c'.charCodeAt(0);
const COPY_FAIL = 'f'.charCodeAt(0);
const SYNC = 'S'.charCodeAt(0);
const READY_FOR_QUERY = 'Z'.charCodeAt(0);
const CLOSE_GRACE_MS = 1_000;

function connectionError(code: string): Error {
  return Object.assign(new Error('Database connection failed.'), { code });
}

/** Visit complete PostgreSQL frames without buffering rows or inspecting SQL or bind values. */
function frameReader(
  onFrame: (type: number, length: number) => void,
  invalid: () => void,
  onStart?: (type: number) => void,
) {
  const header = Buffer.alloc(5);
  let used = 0;
  let length = 0;
  let remaining = 0;
  return (bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length) {
      if (used < header.length) {
        if (used === 0) onStart?.(bytes[offset]!);
        const size = Math.min(header.length - used, bytes.length - offset);
        header.set(bytes.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used < header.length) return;
        length = header.readUInt32BE(1);
        remaining = length - 4;
        if (remaining < 0) return invalid();
      }
      const consumed = Math.min(remaining, bytes.length - offset);
      offset += consumed;
      remaining -= consumed;
      if (remaining === 0) {
        used = 0;
        onFrame(header[0]!, length);
      }
    }
  };
}

type WatchedSocket = postgres.SocketLike & {
  getPeerCertificate?: TLSSocket['getPeerCertificate'];
  ref: Socket['ref'];
  unref: Socket['unref'];
};

type SocketListener =
  | ['data', (bytes: Uint8Array) => void]
  | ['drain' | 'close', () => void]
  | ['error', (error: postgres.Error) => void];

function watch(socket: Socket, ms: number): WatchedSocket {
  let started = false;
  let referenced = true;
  let sending = false;
  let queued = 0;
  let exchangeTimer: NodeJS.Timeout | undefined;
  let exchangeDeadline: number | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  const data = new EventEmitter<{ data: [Uint8Array] }>();

  const incoming = frameReader((type, length) => {
    if (type !== READY_FOR_QUERY) return;
    if (length !== 5) return destroy();
    if (!started) {
      started = true;
      return;
    }
    if (queued === 0) return;
    queued--;
    clearExchange();
    arm(); // The next exchange's earlier time on the wire was spent waiting.
  }, destroy);
  // A simple Query or extended Sync ends a group and earns one ReadyForQuery.
  // Extended Parse/Describe/Flush alone is already work, even before a Sync.
  const outgoing = frameReader(
    (type) => {
      if (type === QUERY || type === SYNC) {
        queued++;
        sending = false;
      }
    },
    destroy,
    (type) => {
      // The original COPY exchange already owns the deadline.
      if (type !== COPY_DATA && type !== COPY_DONE && type !== COPY_FAIL) sending = true;
    },
  );

  function arm() {
    if (exchangeTimer === undefined && (queued > 0 || sending) && !socket.destroyed) {
      exchangeDeadline = performance.now() + ms;
      exchangeTimer = setTimeout(destroy, ms);
    }
  }

  function clearExchange() {
    clearTimeout(exchangeTimer);
    exchangeTimer = undefined;
    exchangeDeadline = undefined;
  }

  function destroy(error?: Error) {
    if (!socket.destroyed) socket.destroy(error);
  }

  function expired() {
    if (exchangeDeadline !== undefined && performance.now() >= exchangeDeadline) destroy();
    return socket.destroyed;
  }

  function receive(bytes: Uint8Array) {
    // Enforce the same boundary when a reply runs before an already-due timer.
    if (expired()) return;
    incoming(bytes);
    if (!socket.destroyed) data.emit('data', bytes);
  }

  function startClosing() {
    if (closeTimer === undefined && !socket.destroyed) {
      closeTimer = setTimeout(destroy, CLOSE_GRACE_MS);
      if (!referenced) closeTimer.unref();
    }
  }

  socket.on('data', receive);
  socket.on('end', startClosing);
  socket.on('finish', startClosing);
  socket.once('close', () => {
    clearExchange();
    clearTimeout(closeTimer);
    socket.off('data', receive);
    socket.off('end', startClosing);
    socket.off('finish', startClosing);
    data.removeAllListeners();
  });
  if (socket.readableEnded || socket.writableEnded) startClosing();

  // The driver owns PostgreSQL startup, authentication, cancellation and the
  // pool. It sees an ordinary disconnect and rejects work bound to this socket.
  return {
    negotiated: true,
    write(bytes) {
      if (expired() || closeTimer !== undefined) return false;
      if (started) {
        outgoing(bytes);
        if (socket.destroyed) return false;
        arm(); // If the queue was empty, this write put the exchange at its head.
      }
      return socket.write(bytes);
    },
    end(data) {
      if (socket.destroyed) return;
      startClosing();
      if (socket.writableEnded) return;
      if (data === undefined) socket.end();
      else socket.end(data);
    },
    destroy,
    pause: socket.pause.bind(socket),
    resume: socket.resume.bind(socket),
    on(...[event, listener]: SocketListener) {
      if (event === 'data') return data.on(event, listener);
      return socket.on(event, listener);
    },
    off(event, listener) {
      if (event === 'data') return data.off(event, listener);
      return socket.off(event, listener);
    },
    setKeepAlive: socket.setKeepAlive.bind(socket),
    // Preserve channel binding and socket liveness controls across the wrapper.
    ...(socket instanceof tls.TLSSocket
      ? { getPeerCertificate: socket.getPeerCertificate.bind(socket) }
      : {}),
    ref() {
      referenced = true;
      closeTimer?.ref();
      return socket.ref();
    },
    unref() {
      referenced = false;
      closeTimer?.unref();
      return socket.unref();
    },
  };
}

/**
 * Postgres.js can upgrade its own socket to TLS, which would bypass the
 * watchdog. Negotiate before returning the documented custom SocketLike.
 */
export function socketWithWireDeadline(ms: number): NonNullable<postgres.Options['socket']> {
  return async (options, host, port) => {
    const target = options.path ? { path: options.path } : { host, port };
    const raw = net.connect(target);
    let socket = raw;
    const stop = new AbortController();
    const closed = () => stop.abort(connectionError('CONNECTION_CLOSED'));
    // The driver cannot close a custom socket until the factory returns it.
    const timer = setTimeout(
      () => stop.abort(connectionError('CONNECT_TIMEOUT')),
      (options.connect_timeout || 2) * 1000,
    );
    raw.once('close', closed);
    try {
      await once(raw, 'connect', { signal: stop.signal });
      raw.setNoDelay(true);
      const { ssl, sslnegotiation } = options;
      if (ssl && ssl !== 'disable') {
        const optional = ssl === 'allow' || ssl === 'prefer';
        const direct = sslnegotiation === 'direct';
        let accepted = direct;
        if (!direct) {
          const reply = once(raw, 'data', { signal: stop.signal });
          raw.write(SSL_REQUEST);
          const [answer] = (await reply) as [Buffer];
          accepted = answer.length === 1 && answer[0] === 83;
          if (!accepted && !(optional && answer.length === 1 && answer[0] === 78)) {
            throw connectionError('SSL_NOT_SUPPORTED');
          }
        }
        if (accepted) {
          const tlsOptions =
            typeof ssl === 'object'
              ? ssl
              : optional || ssl === 'require'
                ? { rejectUnauthorized: false }
                : {};
          socket = tls.connect({
            ...target,
            socket: raw,
            ...(host && !options.path && net.isIP(host) === 0 ? { servername: host } : {}),
            ...tlsOptions,
            ...(direct ? { ALPNProtocols: ['postgresql'] } : {}),
          });
          await once(socket, 'secureConnect', { signal: stop.signal });
        }
      }
      return watch(socket, ms);
    } catch (error) {
      if (!socket.destroyed) socket.destroy();
      if (raw !== socket && !raw.destroyed) raw.destroy();
      throw stop.signal.aborted ? stop.signal.reason : error;
    } finally {
      clearTimeout(timer);
      raw.off('close', closed);
    }
  };
}
