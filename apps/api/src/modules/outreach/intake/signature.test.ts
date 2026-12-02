import { describe, expect, it } from 'vitest';
import { REPLAY_WINDOW_SECONDS, sign, signingKey, verifySignature } from './signature.js';

const secret = 'test-session-secret-that-is-long-enough-000000';
const key = signingKey(secret, 'webhook');
const body = Buffer.from('{"schemaVersion":1,"records":[]}');
const now = new Date('2026-12-02T12:00:00Z');
const ts = Math.floor(now.getTime() / 1000);

const check = (input: Partial<Parameters<typeof verifySignature>[0]>) =>
  verifySignature({
    key,
    body,
    timestamp: String(ts),
    signature: `v1=${sign(key, ts, body)}`,
    now,
    ...input,
  });

describe('HMAC signatures', () => {
  it('accepts the exact body and timestamp it was made for', () => {
    expect(check({})).toEqual({ ok: true });
  });

  it('refuses a changed body, timestamp or key', () => {
    expect(check({ body: Buffer.from('{"schemaVersion":1,"records":[] }') })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
    expect(check({ timestamp: String(ts + 1) })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
    expect(check({ key: signingKey(secret, 'agent_batch') })).toEqual({
      ok: false,
      reason: 'signature_invalid',
    });
  });

  it('refuses a replay outside the five-minute window, either side', () => {
    const old = ts - REPLAY_WINDOW_SECONDS - 1;
    expect(check({ timestamp: String(old), signature: `v1=${sign(key, old, body)}` })).toEqual({
      ok: false,
      reason: 'timestamp_outside_window',
    });
    const future = ts + REPLAY_WINDOW_SECONDS + 1;
    expect(
      check({ timestamp: String(future), signature: `v1=${sign(key, future, body)}` }),
    ).toEqual({
      ok: false,
      reason: 'timestamp_outside_window',
    });
    const edge = ts - REPLAY_WINDOW_SECONDS;
    expect(check({ timestamp: String(edge), signature: `v1=${sign(key, edge, body)}` })).toEqual({
      ok: true,
    });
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

  it('accepts any one of several v1 values while a key rotates', () => {
    const good = sign(key, ts, body);
    expect(check({ signature: `v1=${'0'.repeat(64)}, v1=${good}` })).toEqual({ ok: true });
  });
});
