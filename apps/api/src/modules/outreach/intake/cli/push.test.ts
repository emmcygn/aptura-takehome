import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../sources.js';
import {
  KEY_ID_HEADER,
  SIGNATURE_HEADER,
  verifySignature,
  TIMESTAMP_HEADER,
} from '../signature.js';
import { chunk, EXIT, readRecords, runPush, type FileRecord, type Io } from './push.js';

/* The CLI with a fake file system and a fake API. Every record is made up. */

const KEY_ID = 'ik_0123456789abcdef01234567';
const SECRET = `iks_${'s'.repeat(43)}`;

const person = (n: number) => ({
  sourceRecordId: `rec-${n}`,
  payload: {
    name: { given: 'Ada', family: `Example${String.fromCharCode(97 + (n % 26))}` },
    emails: [`ada.${n}@example.com`],
    consent: { lawfulBasis: 'legitimate_interest' },
  },
});

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fakeIo(
  files: Record<string, string>,
  respond: (call: Call) => { status: number; body: unknown },
  env: Record<string, string> = { APTURA_INTAKE_KEY_ID: KEY_ID, APTURA_INTAKE_KEY_SECRET: SECRET },
) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const io: Io = {
    env,
    cwd: '/work',
    readFile: (path) => {
      const text = files[path];
      return text === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(text);
    },
    fetch: (url, init) => {
      const call = { url, headers: init.headers, body: init.body };
      calls.push(call);
      const reply = respond(call);
      return Promise.resolve({ status: reply.status, json: () => Promise.resolve(reply.body) });
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: () => Promise.resolve(),
  };
  return { io, out, err, calls };
}

/** A stand-in gate: queues everything, reports every record merged once asked. */
function gateThat(status: (record: FileRecord) => string = () => 'queued') {
  return (call: Call) => {
    const body = JSON.parse(call.body) as {
      records?: FileRecord[];
      sourceRecordIds?: string[];
    };
    if (call.url.endsWith('/status')) {
      return {
        status: 200,
        body: {
          records: (body.sourceRecordIds ?? []).map((id) => ({
            sourceRecordId: id,
            status: 'imported',
            merged: true,
            reasons: [],
          })),
        },
      };
    }
    return {
      status: 202,
      body: {
        results: (body.records ?? []).map((record) => ({
          sourceRecordId: record.sourceRecordId,
          status: status(record),
          intakeRecordId: null,
          reasons:
            status(record) === 'quarantined' ? [{ code: 'email_invalid', path: 'emails.0' }] : [],
        })),
      },
    };
  };
}

const file = (records: unknown[]) => JSON.stringify({ schemaVersion: 1, records });

describe('chunking', () => {
  it('keeps each request to 100 records', () => {
    const records = Array.from({ length: 250 }, (_, n) => person(n));
    const { chunks } = chunk(records);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it('keeps each request body under the byte limit', () => {
    const big = (n: number) => ({
      sourceRecordId: `big-${n}`,
      payload: { pad: 'x'.repeat(9_000) },
    });
    const records = Array.from({ length: 70 }, (_, n) => big(n));
    const { chunks, tooLarge } = chunk(records);
    expect(tooLarge).toEqual([]);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(
        Buffer.byteLength(JSON.stringify({ schemaVersion: 1, records: c })),
      ).toBeLessThanOrEqual(256 * 1024);
    }
    expect(chunks.flat()).toHaveLength(70);
  });

  it('reports a record too big for any request instead of sending it', () => {
    const { tooLarge } = chunk([{ sourceRecordId: 'huge', payload: { pad: 'x'.repeat(300_000) } }]);
    expect(tooLarge).toEqual(['huge']);
  });
});

describe('reading files', () => {
  it('reads a batch body or a bare array, and refuses repeated record IDs', () => {
    expect(readRecords('webhook', 'a.json', file([person(1)]))).toMatchObject({ ok: true });
    expect(readRecords('webhook', 'a.json', JSON.stringify([person(1)]))).toMatchObject({
      ok: true,
    });
    expect(readRecords('webhook', 'a.json', file([person(1), person(1)]))).toEqual({
      ok: false,
      reasons: [{ code: 'payload_invalid', path: 'records.1.sourceRecordId' }],
    });
  });

  it('splits a CSV for a CSV source past one request of rows, and refuses CSV for JSON sources', () => {
    const header = 'id,full_name,emails';
    const rows = Array.from({ length: 150 }, (_, n) => `r${n},Ada Example,ada.${n}@example.com`);
    const read = readRecords('csv', 'people.csv', [header, ...rows].join('\n'));
    expect(read.ok && read.records.length).toBe(150);
    expect(readRecords('webhook', 'people.csv', header)).toMatchObject({ ok: false });
  });
});

describe('intake:push', () => {
  it('signs every request with the key from the environment and exits 0 when all are accepted', async () => {
    const records = Array.from({ length: 120 }, (_, n) => person(n));
    const { io, out, calls } = fakeIo({ '/work/people.json': file(records) }, gateThat());
    const code = await runPush(['--source', 'webhook', '--file', 'people.json'], io);
    expect(code).toBe(EXIT.ok);
    const pushes = calls.filter((call) => !call.url.endsWith('/status'));
    expect(pushes).toHaveLength(2);
    for (const call of pushes) {
      expect(call.url).toBe('http://localhost:4000/api/intake/v1/webhook');
      expect(call.headers[KEY_ID_HEADER]).toBe(KEY_ID);
      expect(
        verifySignature({
          secret: SECRET,
          body: Buffer.from(call.body),
          timestamp: call.headers[TIMESTAMP_HEADER],
          signature: call.headers[SIGNATURE_HEADER],
        }),
      ).toEqual({ ok: true });
    }
    expect(out).toContain('accepted     120');
    expect(out).toContain('merged       120');
  });

  it('exits 1 and lists reason codes when anything is quarantined', async () => {
    const { io, out } = fakeIo(
      { '/work/people.json': file([person(1), person(2)]) },
      gateThat((record) => (record.sourceRecordId === 'rec-2' ? 'quarantined' : 'queued')),
    );
    const code = await runPush(['--', '--source', 'webhook', '--file', 'people.json'], io);
    expect(code).toBe(EXIT.rejected);
    expect(out).toContain('quarantined  1');
    expect(out).toContain('  rec-2: email_invalid at emails.0');
  });

  it('stops at a 401 and exits 1', async () => {
    const records = Array.from({ length: 150 }, (_, n) => person(n));
    const { io, err, calls } = fakeIo({ '/work/people.json': file(records) }, () => ({
      status: 401,
      body: {
        error: { reason: 'key_invalid', message: 'The key is unknown, revoked or expired.' },
      },
    }));
    const code = await runPush(['--source', 'webhook', '--file', 'people.json'], io);
    expect(code).toBe(EXIT.rejected);
    expect(calls).toHaveLength(1);
    expect(err.join('\n')).toContain('401 key_invalid');
  });

  it('checks locally in a dry run, sends nothing and needs no key', async () => {
    const bad = { sourceRecordId: 'bad-1', payload: ADAPTERS.webhook.samples.invalid };
    const { io, out, calls } = fakeIo(
      { '/work/people.json': file([person(1), bad]) },
      gateThat(),
      {},
    );
    const code = await runPush(['--source', 'webhook', '--file', 'people.json', '--dry-run'], io);
    expect(code).toBe(EXIT.rejected);
    expect(calls).toHaveLength(0);
    expect(out).toContain('accepted     1');
    expect(out.join('\n')).toContain('bad-1: unknown_field at favouriteColour');
  });

  it('exits 2 and sends nothing for usage and file problems', async () => {
    const files = { '/work/people.json': file([person(1)]), '/work/bad.json': '{' };
    const cases: [string[], Record<string, string>?][] = [
      [['--file', 'people.json']],
      [['--source', 'nope', '--file', 'people.json']],
      [['--source', 'webhook', '--file', 'missing.json']],
      [['--source', 'webhook', '--file', 'bad.json']],
      [['--source', 'webhook', '--file', 'people.json'], {}],
      [['--source', 'webhook', '--file', 'people.json', '--url', 'http://api.example.com']],
      [['--source', 'webhook', '--file', 'people.json', '--secret', SECRET]],
    ];
    for (const [argv, env] of cases) {
      const { io, calls } = fakeIo(files, gateThat(), env);
      expect(await runPush(argv, io)).toBe(EXIT.usage);
      expect(calls).toHaveLength(0);
    }
  });

  it('never prints the secret, even when it is malformed', async () => {
    const wrong = 'iks_not-a-real-secret';
    const { io, out, err } = fakeIo({ '/work/people.json': file([person(1)]) }, gateThat(), {
      APTURA_INTAKE_KEY_ID: KEY_ID,
      APTURA_INTAKE_KEY_SECRET: wrong,
    });
    expect(await runPush(['--source', 'webhook', '--file', 'people.json'], io)).toBe(EXIT.usage);
    const good = fakeIo({ '/work/people.json': file([person(1)]) }, gateThat());
    await runPush(['--source', 'webhook', '--file', 'people.json'], good.io);
    const printed = [...out, ...err, ...good.out, ...good.err].join('\n');
    expect(printed).not.toContain(wrong);
    expect(printed).not.toContain(SECRET);
  });
});
