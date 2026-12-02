import { createHash, createHmac } from 'node:crypto';
import type { Env } from './env.js';

export interface IntakeKeyEncryptionKey {
  /** 32 bytes for AES-256-GCM. */
  key: Buffer;
  /** Saved with each encrypted secret, so a changed key is noticed instead of failing obscurely. */
  fingerprint: string;
  /** `configured`: INTAKE_KEY_ENCRYPTION_KEY. `derived`: from SESSION_SECRET, outside production only. */
  origin: 'configured' | 'derived';
}

/**
 * The key that encrypts intake partner keys at rest, or null when partner
 * keys are off (production without INTAKE_KEY_ENCRYPTION_KEY). The derived
 * fallback keeps local runs and tests free of extra setup; it is never used
 * in production.
 */
export function intakeKeyEncryptionKey(
  env: Pick<Env, 'NODE_ENV' | 'SESSION_SECRET' | 'INTAKE_KEY_ENCRYPTION_KEY'>,
): IntakeKeyEncryptionKey | null {
  let key: Buffer;
  let origin: IntakeKeyEncryptionKey['origin'];
  if (env.INTAKE_KEY_ENCRYPTION_KEY !== undefined) {
    key = Buffer.from(env.INTAKE_KEY_ENCRYPTION_KEY, 'base64');
    origin = 'configured';
  } else if (env.NODE_ENV !== 'production') {
    key = createHmac('sha256', env.SESSION_SECRET)
      .update('aptura.intake_key_encryption.v1')
      .digest();
    origin = 'derived';
  } else {
    return null;
  }
  const fingerprint = createHash('sha256')
    .update('aptura.intake_key_fingerprint.v1:')
    .update(key)
    .digest('hex')
    .slice(0, 16);
  return { key, fingerprint, origin };
}
