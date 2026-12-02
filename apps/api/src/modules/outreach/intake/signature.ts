import { createHmac, timingSafeEqual } from 'node:crypto';

/*
 * Signed HTTP intake. A partner holds a key ID (public) and a secret (shown
 * once, when ops creates the key). For each request it computes
 *   v1 = hex(HMAC-SHA256(secret, "<timestamp>.<raw body>"))
 * with the secret's UTF-8 bytes as the HMAC key, and sends
 *   x-aptura-key-id: <key ID>
 *   x-aptura-timestamp: <unix seconds>
 *   x-aptura-signature: v1=<hex>
 * The gate refuses a timestamp more than five minutes from its clock, so a
 * captured request cannot be replayed later, and `(source, sourceRecordId)`
 * idempotency makes a replay inside the window a no-op.
 *
 * This file is pure: the CLI signs with it and the route verifies with it.
 */

export const KEY_ID_HEADER = 'x-aptura-key-id';
export const SIGNATURE_HEADER = 'x-aptura-signature';
export const TIMESTAMP_HEADER = 'x-aptura-timestamp';
export const REPLAY_WINDOW_SECONDS = 5 * 60;

export function sign(secret: string | Buffer, timestamp: number, body: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

/** The three headers a partner sends with `body`. */
export function signedHeaders(
  key: { keyId: string; secret: string },
  body: Buffer | string,
  now = new Date(),
): Record<string, string> {
  const timestamp = Math.floor(now.getTime() / 1000);
  return {
    [KEY_ID_HEADER]: key.keyId,
    [TIMESTAMP_HEADER]: String(timestamp),
    [SIGNATURE_HEADER]: `v1=${sign(key.secret, timestamp, body)}`,
  };
}

export type SignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'signature_missing'
        | 'signature_invalid'
        | 'timestamp_invalid'
        | 'timestamp_outside_window';
    };

export function verifySignature(input: {
  secret: string | Buffer;
  body: Buffer;
  timestamp: string | undefined;
  signature: string | undefined;
  now?: Date;
}): SignatureCheck {
  if (input.signature === undefined || input.timestamp === undefined) {
    return { ok: false, reason: 'signature_missing' };
  }
  if (!/^\d{1,12}$/.test(input.timestamp)) return { ok: false, reason: 'timestamp_invalid' };
  const timestamp = Number(input.timestamp);
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (Math.abs(now - timestamp) > REPLAY_WINDOW_SECONDS) {
    return { ok: false, reason: 'timestamp_outside_window' };
  }
  const expected = Buffer.from(sign(input.secret, timestamp, input.body), 'hex');
  const candidates = input.signature
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('v1='))
    .map((part) => part.slice(3));
  for (const candidate of candidates.slice(0, 5)) {
    if (!/^[0-9a-f]{64}$/.test(candidate)) continue;
    if (timingSafeEqual(Buffer.from(candidate, 'hex'), expected)) return { ok: true };
  }
  return { ok: false, reason: 'signature_invalid' };
}
