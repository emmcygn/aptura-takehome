import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IntakeSource } from '@aptura/db';

/*
 * Signed HTTP intake. The sender computes
 *   v1 = hex(HMAC-SHA256(key, "<timestamp>.<raw body>"))
 * and sends `x-aptura-timestamp: <unix seconds>` and
 * `x-aptura-signature: v1=<hex>` (several `v1=` values, comma-separated, are
 * allowed while a key rotates). The gate refuses a timestamp more than five
 * minutes from its clock, so a captured request cannot be replayed later, and
 * `(source, sourceRecordId)` idempotency makes a replay inside the window a
 * no-op.
 */

export const SIGNATURE_HEADER = 'x-aptura-signature';
export const TIMESTAMP_HEADER = 'x-aptura-timestamp';
export const REPLAY_WINDOW_SECONDS = 5 * 60;

/**
 * One key per source, derived from SESSION_SECRET so this version needs no new
 * secret. Before a real partner is connected, give each partner its own key
 * through `@aptura/config` (docs/intake.md).
 */
export function signingKey(secret: string, source: IntakeSource): Buffer {
  return createHmac('sha256', secret).update(`aptura.intake.v1:${source}`).digest();
}

export function sign(key: Buffer, timestamp: number, body: Buffer | string): string {
  return createHmac('sha256', key).update(`${timestamp}.`).update(body).digest('hex');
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
  key: Buffer;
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
  const expected = Buffer.from(sign(input.key, timestamp, input.body), 'hex');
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
