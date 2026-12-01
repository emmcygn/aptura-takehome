import { once } from 'node:events';
import net, { type Socket } from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import type postgres from 'postgres';

const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const QUERY = 'Q'.charCodeAt(0);
const SYNC = 'S'.charCodeAt(0);
const READY_FOR_QUERY = 'Z'.charCodeAt(0);

function connectionError(code: string): Error {
  return Object.assign(new Error('Database connection failed.'), { code });
}

/** Visit complete PostgreSQL frames without buffering rows or inspecting SQL or bind values. */
function frameReader(onFrame: (type: number) => void, invalid: () => void, onStart?: () => void) {
  const header = Buffer.alloc(5);
  let used = 0;
  let remaining = 0;
  return (bytes: Uint8Array) => {
    let offset = 0;
    while (offset < bytes.length) {
      if (used < header.length) {
        if (used === 0) onStart?.();
        const size = Math.min(header.length - used, bytes.length - offset);
        header.set(bytes.subarray(offset, offset + size), used);
        used += size;
        offset += size;
        if (used < header.length) return;
        remaining = header.readUInt32BE(1) - 4;
        if (remaining < 0) return invalid();
      }
      const consumed = Math.min(remaining, bytes.length - offset);
      offset += consumed;
      remaining -= consumed;
      if (remaining === 0) {
        used = 0;
        onFrame(header[0]!);
      }
    }
  };
}

type WatchedSocket = postgres.SocketLike & {
  getPeerCertificate?: TLSSocket['getPeerCertificate'];
  ref: Socket['ref'];
  unref: Socket['unref'];
};

function watch(socket: Socket, ms: number): WatchedSocket {
  let started = false;
  let sending: number | undefined;
  const exchanges: number[] = [];
  let timer: NodeJS.Timeout | undefined;

  const destroy = () => socket.destroy();
  const incoming = frameReader((type) => {
    if (type !== READY_FOR_QUERY) return;
    if (!started) {
      started = true;
      return;
    }
    exchanges.shift();
    clearTimeout(timer);
    timer = undefined;
    arm();
  }, destroy);
  // A simple Query or extended Sync ends a group and earns one ReadyForQuery.
  // Extended Parse/Describe/Flush alone is already work, even before a Sync.
  const outgoing = frameReader(
    (type) => {
      if (type === QUERY || type === SYNC) {
        exchanges.push(sending ?? performance.now());
        sending = undefined;
      }
    },
    destroy,
    () => {
      sending ??= performance.now();
    },
  );

  function arm() {
    const oldest = exchanges[0] ?? sending;
    if (timer === undefined && oldest !== undefined && !socket.destroyed) {
      timer = setTimeout(destroy, Math.max(0, ms - (performance.now() - oldest)));
    }
  }

  socket.on('data', incoming);
  socket.once('close', () => clearTimeout(timer));

  // The driver owns PostgreSQL startup, authentication, cancellation and the
  // pool. It sees an ordinary disconnect and rejects work bound to this socket.
  return {
    negotiated: true,
    write(bytes) {
      if (started) {
        outgoing(bytes);
        arm();
      }
      return socket.write(bytes);
    },
    end(data) {
      if (data === undefined) socket.end();
      else socket.end(data);
    },
    destroy: socket.destroy.bind(socket),
    pause: socket.pause.bind(socket),
    resume: socket.resume.bind(socket),
    on: socket.on.bind(socket),
    off: socket.off.bind(socket),
    setKeepAlive: socket.setKeepAlive.bind(socket),
    // Preserve channel binding and socket liveness controls across the wrapper.
    ...(socket instanceof tls.TLSSocket
      ? { getPeerCertificate: socket.getPeerCertificate.bind(socket) }
      : {}),
    ref: socket.ref.bind(socket),
    unref: socket.unref.bind(socket),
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
      () => {
        stop.abort(connectionError('CONNECT_TIMEOUT'));
        socket.destroy();
        raw.destroy();
      },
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
      socket.destroy();
      raw.destroy();
      throw stop.signal.aborted ? stop.signal.reason : error;
    } finally {
      clearTimeout(timer);
      raw.off('close', closed);
    }
  };
}
