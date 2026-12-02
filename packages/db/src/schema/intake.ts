import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id, inList, jsonObject, sha256Hex, timestamptz } from './columns.js';
import { prospects, prospectSources } from './outreach.js';

/*
 * The sourcing intake gateway (outreach module, `intake/`). Every candidate from
 * any source arrives as one envelope `{source, sourceRecordId, receivedAt,
 * schemaVersion, payload}`. A source adapter maps the payload to one canonical
 * candidate; the gate validates it, and the worker imports it into
 * `prospect_source_records` and queues the dedup job. See docs/intake.md.
 *
 * Privacy: a row keeps only provenance metadata once it is imported. The
 * canonical candidate is held only while queued, and the raw payload only
 * while quarantined (so ops can fix and replay it). Erasure and suppression
 * clear both.
 */

export const INTAKE_SOURCES = [
  'csv',
  'agent_batch',
  'webhook',
  'referral_form',
  'linkedin_export',
] as const;
export type IntakeSource = (typeof INTAKE_SOURCES)[number];

export const INTAKE_STATUSES = [
  /** Valid; held until the worker imports it. */
  'queued',
  /** Imported into `prospect_source_records`; only metadata is left. */
  'imported',
  /** Invalid; the payload is held with machine-readable reasons until fixed. */
  'quarantined',
  /** Refused for good (an erased or suppressed person); nothing is held. */
  'rejected',
] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];

/** Which W1 source each intake source feeds. One per intake source, made on first import. */
export const intakeSourceLinks = pgTable(
  'intake_source_links',
  {
    source: text('source', { enum: INTAKE_SOURCES }).primaryKey(),
    prospectSourceId: uuid('prospect_source_id')
      .notNull()
      .references(() => prospectSources.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    check('intake_source_links_source_check', inList('source', INTAKE_SOURCES)),
    unique('intake_source_links_prospect_source_unique').on(t.prospectSourceId),
  ],
);

/** One envelope, once per `(source, sourceRecordId)`. */
export const intakeRecords = pgTable(
  'intake_records',
  {
    id: id(),
    source: text('source', { enum: INTAKE_SOURCES }).notNull(),
    /** sha256 of the sender's record ID, which may itself be personal data. */
    sourceRecordKey: text('source_record_key').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    receivedAt: timestamptz('received_at').notNull(),
    status: text('status', { enum: INTAKE_STATUSES }).notNull(),
    /** `[{code, path}]`: fixed codes and field paths, never values. */
    reasons: jsonb('reasons')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** `{field: {from, adapter, untrusted?}}`: where each canonical field came from. No values. */
    provenance: jsonb('provenance')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Field names the adapter dropped because the source sent them unasked. */
    strippedFields: text('stripped_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The canonical candidate, only while queued. */
    candidate: jsonb('candidate'),
    /** The raw payload, only while quarantined. */
    heldPayload: jsonb('held_payload'),
    /** sha256 of each normalized email, so erasure and suppression find held rows. */
    emailHashes: text('email_hashes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The prospect the import created. Follow `merged_into` for the person today. */
    prospectId: uuid('prospect_id').references(() => prospects.id, { onDelete: 'restrict' }),
    replayCount: integer('replay_count').notNull().default(0),
    lastReceivedAt: timestamptz('last_received_at').notNull().defaultNow(),
    importedAt: timestamptz('imported_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('intake_records_source_key_unique').on(t.source, t.sourceRecordKey),
    check('intake_records_source_check', inList('source', INTAKE_SOURCES)),
    check('intake_records_status_check', inList('status', INTAKE_STATUSES)),
    check('intake_records_key_check', sha256Hex('source_record_key')),
    check('intake_records_schema_version_check', sql`schema_version BETWEEN 1 AND 1000`),
    check('intake_records_provenance_check', jsonObject('provenance')),
    check('intake_records_reasons_check', sql`jsonb_typeof(reasons) = 'array'`),
    check(
      'intake_records_held_check',
      sql`(candidate IS NULL OR status = 'queued')
        AND (held_payload IS NULL OR status = 'quarantined')
        AND (status <> 'imported' OR prospect_id IS NOT NULL)`,
    ),
    check(
      'intake_records_size_check',
      sql`octet_length(coalesce(candidate::text, '')) <= 32000
        AND octet_length(coalesce(held_payload::text, '')) <= 32000
        AND octet_length(provenance::text) <= 16000
        AND octet_length(reasons::text) <= 16000`,
    ),
    index('intake_records_prospect_idx').on(t.prospectId),
    index('intake_records_status_idx').on(t.source, t.status, t.lastReceivedAt.desc().nullsFirst()),
    index('intake_records_email_hashes_idx').using('gin', t.emailHashes),
    // The quarantine across every source, newest first.
    index('intake_records_status_received_idx').on(
      t.status,
      t.lastReceivedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    // Recent records that got through, newest first.
    index('intake_records_recent_idx')
      .on(t.lastReceivedAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`status <> 'quarantined'`),
  ],
);

export type IntakeRecord = typeof intakeRecords.$inferSelect;

/**
 * Partner keys for the signed HTTP route: one or more per source, so a key can
 * be rotated with overlap. Ops creates and revokes them on the Sources page;
 * the audit trail is the `intake_key.*` events.
 *
 * The secret is encrypted (AES-256-GCM with the key ID and source as
 * associated data), not hashed: HMAC verification needs the raw key. The
 * encryption key comes from `INTAKE_KEY_ENCRYPTION_KEY` (`@aptura/config`).
 */
export const intakePartnerKeys = pgTable(
  'intake_partner_keys',
  {
    id: id(),
    /** Public: sent in `x-aptura-key-id`. `ik_` and 24 hex characters. */
    keyId: text('key_id').notNull(),
    source: text('source', { enum: INTAKE_SOURCES }).notNull(),
    /** Ops' label, e.g. the partner's name. */
    name: text('name').notNull(),
    /** base64 of `iv (12) | tag (16) | ciphertext`. */
    secretCiphertext: text('secret_ciphertext').notNull(),
    /** Which encryption key sealed it (a fingerprint, not the key). */
    encryptionKeyFingerprint: text('encryption_key_fingerprint').notNull(),
    /** The secret's last four characters, so ops can tell keys apart. */
    secretHint: text('secret_hint').notNull(),
    expiresAt: timestamptz('expires_at'),
    revokedAt: timestamptz('revoked_at'),
    lastUsedAt: timestamptz('last_used_at'),
    requestCount: integer('request_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique('intake_partner_keys_key_id_unique').on(t.keyId),
    check('intake_partner_keys_source_check', inList('source', INTAKE_SOURCES)),
    check('intake_partner_keys_key_id_check', sql`key_id ~ '^ik_[0-9a-f]{24}$'`),
    check('intake_partner_keys_name_check', sql`char_length(name) BETWEEN 1 AND 80`),
    check('intake_partner_keys_hint_check', sql`secret_hint ~ '^[A-Za-z0-9_-]{4}$'`),
    check(
      'intake_partner_keys_fingerprint_check',
      sql`encryption_key_fingerprint ~ '^[0-9a-f]{16}$'`,
    ),
    check('intake_partner_keys_ciphertext_check', sql`octet_length(secret_ciphertext) <= 512`),
    check('intake_partner_keys_request_count_check', sql`request_count >= 0`),
    check('intake_partner_keys_expiry_check', sql`expires_at IS NULL OR expires_at > created_at`),
    index('intake_partner_keys_source_idx').on(t.source, t.createdAt.desc().nullsFirst()),
  ],
);

export type IntakePartnerKey = typeof intakePartnerKeys.$inferSelect;
