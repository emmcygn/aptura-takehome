import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/*
 * AWS connects with `sslmode=verify-full` and trusts the RDS CA through
 * NODE_EXTRA_CA_CERTS. These tests prove that `createDb` then checks both the
 * certificate chain and the host name. Node reads NODE_EXTRA_CA_CERTS once, at
 * start-up, so every connection is made by a child process.
 *
 * The server speaks just enough of the Postgres protocol: it answers the
 * SSLRequest, does a real TLS handshake, and replies to the start-up packet
 * with a recognisable error. Seeing that error means the client trusted it.
 */

const run = promisify(execFile);
const TRUSTED = 'APT01';

let dir: string;
const servers: Server[] = [];

async function openssl(...args: string[]): Promise<void> {
  await run('openssl', args, { cwd: dir });
}

async function makeCa(name: string): Promise<void> {
  await openssl(
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`],
    ...['-keyout', `${name}.key`, '-out', `${name}.pem`],
  );
}

async function makeCert(name: string, ca: string, subjectAltName: string): Promise<void> {
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${subjectAltName}\n`);
  await openssl(
    ...['req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`],
    ...['-keyout', `${name}.key`, '-out', `${name}.csr`],
  );
  await openssl(
    ...['x509', '-req', '-days', '2', '-in', `${name}.csr`, '-CA', `${ca}.pem`],
    ...['-CAkey', `${ca}.key`, '-CAcreateserial', '-extfile', `${name}.ext`],
    ...['-out', `${name}.pem`],
  );
}

function fatalError(): Buffer {
  const body = Buffer.from(`SFATAL\0C${TRUSTED}\0Mreached the server over TLS\0\0`);
  const header = Buffer.alloc(5);
  header.write('E', 0);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/** Starts a server with the named certificate; null answers "no TLS here". */
async function listen(cert: string | null): Promise<number> {
  const server = createServer((socket: Socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => {
      if (cert === null) {
        socket.write('N');
        return;
      }
      socket.write('S');
      const secure = new TLSSocket(socket, {
        isServer: true,
        key: readFileSync(join(dir, `${cert}.key`)),
        cert: readFileSync(join(dir, `${cert}.pem`)),
      });
      secure.on('error', () => undefined);
      secure.once('data', () => secure.end(fatalError()));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return (server.address() as AddressInfo).port;
}

/** The error code a fresh process gets when it connects. */
async function connect(url: string, ca: string | null, mode: string): Promise<string> {
  const { stdout } = await run(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('./testing/tls-probe.ts', import.meta.url)),
      url,
      mode,
    ],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        PATH: dirname(process.execPath),
        ...(ca === null ? {} : { NODE_EXTRA_CA_CERTS: join(dir, `${ca}.pem`) }),
      },
    },
  );
  return stdout.trim();
}

const urlFor = (host: string, port: number, sslmode = 'verify-full') =>
  `postgres://aptura:secret@${host}:${port}/aptura?sslmode=${sslmode}`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aptura-tls-'));
  await Promise.all([makeCa('test-ca'), makeCa('other-ca')]);
  await Promise.all([
    makeCert('good', 'test-ca', 'DNS:localhost'),
    makeCert('wrong-host', 'test-ca', 'DNS:db.example.test'),
  ]);
});

afterAll(() => {
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true });
});

describe.each(['default', 'watched'])('createDb with sslmode=verify-full (%s)', (mode) => {
  const probe = (url: string, ca: string | null) => connect(url, ca, mode);
  it('connects when the CA is in NODE_EXTRA_CA_CERTS and the host name matches', async () => {
    expect(await probe(urlFor('localhost', await listen('good')), 'test-ca')).toBe(TRUSTED);
  });

  it('refuses a certificate from a CA it does not know', async () => {
    const port = await listen('good');

    expect(await probe(urlFor('localhost', port), null)).toMatch(/UNABLE_TO_|SELF_SIGNED/);
    expect(await probe(urlFor('localhost', port), 'other-ca')).toMatch(/UNABLE_TO_|SELF_SIGNED/);
  });

  it('refuses a trusted certificate for another host name', async () => {
    const port = await listen('wrong-host');

    expect(await probe(urlFor('localhost', port), 'test-ca')).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('does not accept a "localhost" certificate when it connects to an IP address', async () => {
    const port = await listen('good');

    expect(await probe(urlFor('127.0.0.1', port), 'test-ca')).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('never falls back to plain text when the server says it has no TLS', async () => {
    expect(await probe(urlFor('localhost', await listen(null)), 'test-ca')).toBe(
      'SSL_NOT_SUPPORTED',
    );
  });

  it('is needed: sslmode=require would accept the unknown CA', async () => {
    // Guards the test itself: the refusals above come from verify-full.
    const port = await listen('wrong-host');

    expect(await probe(urlFor('localhost', port, 'require'), null)).toBe(TRUSTED);
  });
});
