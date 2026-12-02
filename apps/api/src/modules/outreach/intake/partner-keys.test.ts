import { intakeKeyEncryptionKey } from '@aptura/config';
import { describe, expect, it } from 'vitest';
import {
  keyState,
  newKeyId,
  newSecret,
  openSecret,
  sealSecret,
  KEY_ID_PATTERN,
} from './partner-keys.js';
import { sign, verifySignature } from './signature.js';

/* Key material and storage, without a database. Every value is made up. */

const env = {
  NODE_ENV: 'test' as const,
  SESSION_SECRET: 'test-session-secret-that-is-long-enough-000000',
  INTAKE_KEY_ENCRYPTION_KEY: undefined,
};
const kek = intakeKeyEncryptionKey(env)!;
const now = new Date('2026-12-02T12:00:00Z');

function stored(source: 'webhook' | 'csv' = 'webhook') {
  const keyId = newKeyId();
  const secret = newSecret();
  return {
    secret,
    row: {
      keyId,
      source,
      secretCiphertext: sealSecret(kek, { keyId, source }, secret),
      encryptionKeyFingerprint: kek.fingerprint,
    },
  };
}

describe('partner key material', () => {
  it('makes a public key ID and a 256-bit secret in fixed shapes', () => {
    expect(newKeyId()).toMatch(KEY_ID_PATTERN);
    expect(newSecret()).toMatch(/^iks_[A-Za-z0-9_-]{43}$/);
    expect(newSecret()).not.toBe(newSecret());
  });

  it('stores the secret sealed, and opens it back for HMAC checks', () => {
    const { secret, row } = stored();
    expect(row.secretCiphertext).not.toContain(secret.slice(4));
    expect(openSecret(kek, row)).toBe(secret);
  });

  it('will not open a ciphertext moved to another key ID or source', () => {
    const { row } = stored();
    expect(openSecret(kek, { ...row, keyId: newKeyId() })).toBeNull();
    expect(openSecret(kek, { ...row, source: 'csv' })).toBeNull();
  });

  it('will not open with another encryption key, or a tampered ciphertext', () => {
    const { row } = stored();
    const other = intakeKeyEncryptionKey({
      ...env,
      INTAKE_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    })!;
    expect(other.fingerprint).not.toBe(kek.fingerprint);
    expect(openSecret(other, row)).toBeNull();
    expect(openSecret(other, { ...row, encryptionKeyFingerprint: other.fingerprint })).toBeNull();
    const raw = Buffer.from(row.secretCiphertext, 'base64');
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 1;
    expect(openSecret(kek, { ...row, secretCiphertext: raw.toString('base64') })).toBeNull();
  });

  it('turns partner keys off in production without INTAKE_KEY_ENCRYPTION_KEY', () => {
    expect(intakeKeyEncryptionKey({ ...env, NODE_ENV: 'production' })).toBeNull();
    const configured = intakeKeyEncryptionKey({
      ...env,
      NODE_ENV: 'production',
      INTAKE_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    });
    expect(configured?.origin).toBe('configured');
    expect(kek.origin).toBe('derived');
  });
});

describe('key state', () => {
  const active = { revokedAt: null, expiresAt: null };

  it('is active until revoked', () => {
    expect(keyState(active, now)).toBe('active');
    expect(keyState({ ...active, revokedAt: new Date(now.getTime() - 1) }, now)).toBe('revoked');
  });

  it('expires at its expiry, not a second later', () => {
    expect(keyState({ ...active, expiresAt: new Date(now.getTime() + 1000) }, now)).toBe('active');
    expect(keyState({ ...active, expiresAt: now }, now)).toBe('expired');
  });

  it('a revoked key stays revoked even if it would also have expired', () => {
    expect(keyState({ revokedAt: now, expiresAt: new Date(0) }, now)).toBe('revoked');
  });

  it('rotation: an old and a new key for one source both verify their own signatures', () => {
    const old = stored();
    const fresh = stored();
    const body = Buffer.from('{"schemaVersion":1,"records":[]}');
    const ts = Math.floor(Date.now() / 1000);
    for (const key of [old, fresh]) {
      const secret = openSecret(kek, key.row)!;
      expect(
        verifySignature({
          secret,
          body,
          timestamp: String(ts),
          signature: `v1=${sign(key.secret, ts, body)}`,
        }),
      ).toEqual({ ok: true });
    }
    // A signature from one key never passes under the other.
    expect(
      verifySignature({
        secret: openSecret(kek, fresh.row)!,
        body,
        timestamp: String(ts),
        signature: `v1=${sign(old.secret, ts, body)}`,
      }),
    ).toEqual({ ok: false, reason: 'signature_invalid' });
  });
});
