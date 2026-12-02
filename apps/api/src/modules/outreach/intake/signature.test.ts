import { describe, expect, it } from 'vitest';
import {
  KEY_ID_HEADER,
  REPLAY_WINDOW_SECONDS,
  sign,
  SIGNATURE_HEADER,
  signedHeaders,
  TIMESTAMP_HEADER,
  verifySignature,
} from './signature.js';

// Made-up key material, shaped like a real one.
const secret = `iks_${'A'.repeat(43)}`;
const otherSecret = `iks_${'B'.repeat(43)}`;
const body = Buffer.from('{"schemaVersion":1,"records":[]}');
const now = new Date('2026-12-02T12:00:00Z');
const ts = Math.floor(now.getTime() / 1000);

const check = (input: Partial<Parameters<typeof verifySignature>[0]>) =>
  verifySignature({
    secret,
    body,
    timestamp: String(ts),
    signature: `v1=${sign(secret, ts, body)}`,
    now,
    ...input,
  });

describe('HMAC signatures', () => {
  it('accepts the exact body and timestamp it was made for', () => {
    expect(check({})).toEqual({ ok: true });
  });

  it('signs with the secret as text, so openssl and curl users get the same value', () => {
    // printf '%s' "1796212800.{...}" | openssl dgst -sha256 -hmac "$SECRET"
    expect(sign(secret, ts, body)).toBe(sign(Buffer.from(secret, 'utf8'), ts, body.toString()));
    expect(sign(secret, ts, body)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds the three headers a partner sends', () => {
    const headers = signedHeaders({ keyId: 'ik_000000000000000000000001', secret }, body, now);
    expect(headers).toEqual({
      [KEY_ID_HEADER]: 'ik_000000000000000000000001',
      [TIMESTAMP_HEADER]: String(ts),
      [SIGNATURE_HEADER]: `v1=${sign(secret, ts, body)}`,
    });
    expect(JSON.stringify(headers)).not.toContain(secret);
  });

  it('refuses a changed body, timestamp or secret', () => {
    expect(check({ body: Buffer.from('{"schemaVersion":1,"records":[] }') })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
    expect(check({ timestamp: String(ts + 1) })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
    expect(check({ secret: otherSecret })).toEqual({ ok: false, reason: 'signature_invalid' });
  });

  it('refuses a replay outside the five-minute window, either side', () => {
    const old = ts - REPLAY_WINDOW_SECONDS - 1;
    expect(check({ timestamp: String(old), signature: `v1=${sign(secret, old, body)}` })).toEqual({
      ok: false,
      reason: 'timestamp_outside_window',
    });
    const future = ts + REPLAY_WINDOW_SECONDS + 1;
    expect(
      check({ timestamp: String(future), signature: `v1=${sign(secret, future, body)}` }),
    ).toEqual({ ok: false, reason: 'timestamp_outside_window' });
    const edge = ts - REPLAY_WINDOW_SECONDS;
    expect(check({ timestamp: String(edge), signature: `v1=${sign(secret, edge, body)}` })).toEqual(
      { ok: true },
    );
  });

  it('refuses missing or malformed headers', () => {
    expect(check({ signature: undefined })).toEqual({ ok: false, reason: 'signature_missing' });
    expect(check({ timestamp: undefined })).toEqual({ ok: false, reason: 'signature_missing' });
    expect(check({ timestamp: '1e9' })).toEqual({ ok: false, reason: 'timestamp_invalid' });
    expect(check({ signature: 'sha256=abc' })).toEqual({ ok: false, reason: 'signature_invalid' });
    expect(check({ signature: `v1=${'z'.repeat(64)}` })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
  });

  it('accepts any one of several v1 values', () => {
    const good = sign(secret, ts, body);
    expect(check({ signature: `v1=${'0'.repeat(64)}, v1=${good}` })).toEqual({ ok: true });
  });
});
