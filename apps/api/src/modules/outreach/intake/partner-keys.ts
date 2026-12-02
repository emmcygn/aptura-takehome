import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { intakeKeyEncryptionKey, type Env, type IntakeKeyEncryptionKey } from '@aptura/config';
import {
  intakePartnerKeys,
  type Db,
  type IntakePartnerKey,
  type IntakeSource,
  type Tx,
} from '@aptura/db';
import { desc, eq, sql } from 'drizzle-orm';
import { AppError, type AppErrorCode } from '../../../core/errors/app-error.js';
import { recordModuleEvent } from '../../../core/events/record-event.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { events } from '../events.js';
import type { IntakeKeyUseOutcome } from './key-outcomes.js';

/*
 * Partner keys for `POST /api/intake/v1/<source>`.
 *
 * Storage: partners sign with HMAC-SHA256, and checking an HMAC needs the raw
 * secret, so a one-way hash cannot work (and a hash used as the HMAC key would
 * itself be the credential). The secret is sealed with AES-256-GCM under a
 * config-held key (`INTAKE_KEY_ENCRYPTION_KEY`), with the key ID and source as
 * associated data, so a ciphertext copied onto another row does not open. A
 * database copy alone cannot sign. The secret is returned once, at creation,
 * and never again.
 */

export const KEY_ID_PATTERN = /^ik_[0-9a-f]{24}$/;
/** Most active keys per source: enough to rotate with overlap, few enough to review. */
export const MAX_ACTIVE_KEYS_PER_SOURCE = 5;

type KeyEnv = Pick<Env, 'NODE_ENV' | 'SESSION_SECRET' | 'INTAKE_KEY_ENCRYPTION_KEY'>;

export const newKeyId = () => `ik_${randomBytes(12).toString('hex')}`;
/** 32 random bytes. The `iks_` prefix lets secret scanners spot a leaked one. */
export const newSecret = () => `iks_${randomBytes(32).toString('base64url')}`;

const aad = (keyId: string, source: IntakeSource) =>
  Buffer.from(`aptura.intake_key.v1:${keyId}:${source}`);

export function sealSecret(
  kek: IntakeKeyEncryptionKey,
  key: { keyId: string; source: IntakeSource },
  secret: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', kek.key, iv);
  cipher.setAAD(aad(key.keyId, key.source));
  const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64');
}

/** The raw secret, or null if this encryption key did not seal it or the row was tampered with. */
export function openSecret(
  kek: IntakeKeyEncryptionKey,
  row: Pick<IntakePartnerKey, 'keyId' | 'source' | 'secretCiphertext' | 'encryptionKeyFingerprint'>,
): string | null {
  if (row.encryptionKeyFingerprint !== kek.fingerprint) return null;
  try {
    const raw = Buffer.from(row.secretCiphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', kek.key, raw.subarray(0, 12));
    decipher.setAAD(aad(row.keyId, row.source));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export type KeyState = 'active' | 'revoked' | 'expired';

export function keyState(
  row: Pick<IntakePartnerKey, 'revokedAt' | 'expiresAt'>,
  now = new Date(),
): KeyState {
  if (row.revokedAt !== null) return 'revoked';
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

const REFUSALS = {
  partner_keys_unconfigured: {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Partner keys are off: INTAKE_KEY_ENCRYPTION_KEY is not set.',
  },
  too_many_active_keys: {
    code: 'CONFLICT',
    message: `A source can have at most ${MAX_ACTIVE_KEYS_PER_SOURCE} active keys. Revoke one first.`,
  },
  expiry_in_past: { code: 'BAD_REQUEST', message: 'The expiry must be in the future.' },
  not_found: { code: 'NOT_FOUND', message: 'There is no such key.' },
} as const satisfies Record<string, { code: AppErrorCode; message: string }>;

export const refuseKey = (reason: keyof typeof REFUSALS) =>
  new AppError({ reason, ...REFUSALS[reason] });

export function encryptionKeyOrThrow(env: KeyEnv): IntakeKeyEncryptionKey {
  const kek = intakeKeyEncryptionKey(env);
  if (kek === null) throw refuseKey('partner_keys_unconfigured');
  return kek;
}

/** What ops may see about a key: never the secret or its ciphertext. */
export function describeKey(row: IntakePartnerKey, now = new Date()) {
  return {
    id: row.id,
    keyId: row.keyId,
    source: row.source,
    name: row.name,
    secretHint: row.secretHint,
    state: keyState(row, now),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
    requestCount: row.requestCount,
    createdAt: row.createdAt,
  };
}
export type PartnerKeySummary = ReturnType<typeof describeKey>;

/**
 * Ops makes a key. Returns the secret, which is shown once and never stored
 * in the clear. Older keys for the source stay active, so the partner can
 * switch over before ops revokes the old one.
 */
export async function createPartnerKey(
  deps: { db: Db; env: KeyEnv },
  input: { source: IntakeSource; name: string; expiresAt: Date | null; actorUserId: string },
): Promise<{ key: PartnerKeySummary; secret: string }> {
  const kek = encryptionKeyOrThrow(deps.env);
  if (input.expiresAt !== null && input.expiresAt.getTime() <= Date.now()) {
    throw refuseKey('expiry_in_past');
  }
  const keyId = newKeyId();
  const secret = newSecret();
  return retryableTransaction(deps.db, async (tx) => {
    // One creator at a time per source, so the active-key cap holds.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`intake_key:${input.source}`}))`);
    const [active] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(intakePartnerKeys)
      .where(
        sql`${intakePartnerKeys.source} = ${input.source}
          AND ${intakePartnerKeys.revokedAt} IS NULL
          AND (${intakePartnerKeys.expiresAt} IS NULL OR ${intakePartnerKeys.expiresAt} > now())`,
      );
    if ((active?.count ?? 0) >= MAX_ACTIVE_KEYS_PER_SOURCE) {
      throw refuseKey('too_many_active_keys');
    }
    const [row] = await tx
      .insert(intakePartnerKeys)
      .values({
        keyId,
        source: input.source,
        name: input.name,
        secretCiphertext: sealSecret(kek, { keyId, source: input.source }, secret),
        encryptionKeyFingerprint: kek.fingerprint,
        secretHint: secret.slice(-4),
        expiresAt: input.expiresAt,
      })
      .returning();
    if (row === undefined) throw new Error('intake key insert returned nothing');
    await recordModuleEvent(tx, events, {
      actor: { id: input.actorUserId, role: 'ops' },
      type: 'intake_key.created',
      subjectType: 'intake_key',
      subjectId: row.id,
      payload: { source: row.source, expires: row.expiresAt !== null },
    });
    return { key: describeKey(row), secret };
  });
}

/** Revoking takes effect on the next request: the route reads the row every time. */
export async function revokePartnerKey(
  db: Db,
  input: { id: string; actorUserId: string },
): Promise<{ status: 'revoked' | 'already_revoked'; key: PartnerKeySummary }> {
  return retryableTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(intakePartnerKeys)
      .where(eq(intakePartnerKeys.id, input.id))
      .for('update');
    if (row === undefined) throw refuseKey('not_found');
    if (row.revokedAt !== null)
      return { status: 'already_revoked' as const, key: describeKey(row) };
    const [updated] = await tx
      .update(intakePartnerKeys)
      .set({ revokedAt: sql`now()` })
      .where(eq(intakePartnerKeys.id, row.id))
      .returning();
    if (updated === undefined) throw new Error('intake key update returned nothing');
    await recordModuleEvent(tx, events, {
      actor: { id: input.actorUserId, role: 'ops' },
      type: 'intake_key.revoked',
      subjectType: 'intake_key',
      subjectId: row.id,
      payload: { source: row.source },
    });
    return { status: 'revoked' as const, key: describeKey(updated) };
  });
}

export async function listPartnerKeys(db: Db, now = new Date()): Promise<PartnerKeySummary[]> {
  const rows = await db
    .select()
    .from(intakePartnerKeys)
    .orderBy(intakePartnerKeys.source, desc(intakePartnerKeys.createdAt))
    .limit(500);
  return rows.map((row) => describeKey(row, now));
}

export type KeyLookup =
  | { ok: true; key: IntakePartnerKey; secret: string }
  | { ok: false; reason: 'key_invalid' | 'partner_keys_unconfigured' };

/**
 * The key for one request. Unknown, revoked, expired, for another source, or
 * unreadable all look the same to the caller (`key_invalid`), so a key ID
 * reveals nothing about which keys exist.
 */
export async function keyForRequest(
  deps: { db: Db | Tx; env: KeyEnv },
  input: { keyId: string | undefined; source: IntakeSource },
  now = new Date(),
): Promise<KeyLookup> {
  const kek = intakeKeyEncryptionKey(deps.env);
  if (kek === null) return { ok: false, reason: 'partner_keys_unconfigured' };
  if (input.keyId === undefined || !KEY_ID_PATTERN.test(input.keyId)) {
    return { ok: false, reason: 'key_invalid' };
  }
  const [row] = await deps.db
    .select()
    .from(intakePartnerKeys)
    .where(eq(intakePartnerKeys.keyId, input.keyId));
  if (row === undefined || row.source !== input.source || keyState(row, now) !== 'active') {
    return { ok: false, reason: 'key_invalid' };
  }
  const secret = openSecret(kek, row);
  if (secret === null) return { ok: false, reason: 'key_invalid' };
  return { ok: true, key: row, secret };
}

/** Counts one authenticated request and writes it to the audit trail. */
export async function recordKeyUse(
  db: Db,
  key: Pick<IntakePartnerKey, 'id' | 'source'>,
  outcome: IntakeKeyUseOutcome,
): Promise<void> {
  await retryableTransaction(db, async (tx) => {
    await tx
      .update(intakePartnerKeys)
      .set({
        lastUsedAt: sql`now()`,
        requestCount: sql`${intakePartnerKeys.requestCount} + 1`,
      })
      .where(eq(intakePartnerKeys.id, key.id));
    await recordModuleEvent(tx, events, {
      actor: null,
      type: 'intake_key.used',
      subjectType: 'intake_key',
      subjectId: key.id,
      payload: { source: key.source, outcome },
    });
  });
}
