import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import {
  citext,
  createdAt,
  id,
  identifierName,
  inList,
  jsonObject,
  normalizedTags,
  sha256Hex,
  timestamptz,
} from './columns.js';
import { users } from './identity.js';

/*
 * Outbound sourcing (the outreach module). A source record is one row from one
 * list, saved once. Every record points at the prospect (person) it created.
 * Prospects merge by setting `merged_into`; they are never deleted and their
 * IDs are never reused, so a prospect ID seen anywhere still resolves. All of
 * this is personal data about people who never signed up: see docs/outbound.md
 * for erasure and retention.
 */

export const PROSPECT_SOURCE_KINDS = [
  'conference_list',
  'publication',
  'referral',
  'csv_upload',
  'agent_run',
] as const;
export type ProspectSourceKind = (typeof PROSPECT_SOURCE_KINDS)[number];

export const PROSPECT_STATUSES = [
  'new',
  'contacted',
  'replied',
  'converted',
  'do_not_contact',
] as const;
export type ProspectStatus = (typeof PROSPECT_STATUSES)[number];

/** The matcher's rules (`MATCH_RULES` in the domain package) plus a person's decision. */
export const PROSPECT_MERGE_RULES = [
  'exact_email',
  'exact_linkedin',
  'exact_npi',
  'exact_orcid',
  'exact_phone',
  'fuzzy_score',
  'manual',
] as const;
export type ProspectMergeRule = (typeof PROSPECT_MERGE_RULES)[number];

export const PROSPECT_REVIEW_STATUSES = ['open', 'merged', 'dismissed'] as const;
export type ProspectReviewStatus = (typeof PROSPECT_REVIEW_STATUSES)[number];

export const OUTREACH_ENROLLMENT_STATES = [
  'queued',
  'sent',
  'followed_up',
  'replied',
  'converted',
  'stopped',
] as const;
export type OutreachEnrollmentState = (typeof OUTREACH_ENROLLMENT_STATES)[number];

export const OUTREACH_SEND_OUTCOMES = ['accepted', 'not_accepted', 'unknown'] as const;
export type OutreachSendOutcome = (typeof OUTREACH_SEND_OUTCOMES)[number];

export const CONTACT_SUPPRESSION_REASONS = [
  'unsubscribed',
  'bounced',
  'complained',
  'manual',
  'erased',
] as const;
export type ContactSuppressionReason = (typeof CONTACT_SUPPRESSION_REASONS)[number];

/** One list or run that found people: a speaker list, a referral CSV, an agent run. */
export const prospectSources = pgTable(
  'prospect_sources',
  {
    id: id(),
    kind: text('kind', { enum: PROSPECT_SOURCE_KINDS }).notNull(),
    label: text('label').notNull(),
    /** Null for seeded or system sources. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    check('prospect_sources_kind_check', inList('kind', PROSPECT_SOURCE_KINDS)),
    check('prospect_sources_label_check', sql`length(btrim(label)) BETWEEN 1 AND 200`),
    index('prospect_sources_created_by_idx').on(t.createdBy),
    index('prospect_sources_created_at_idx').on(t.createdAt.desc().nullsFirst()),
  ],
);

/** A person. Golden fields are recomputed from their source records on every merge. */
export const prospects = pgTable(
  'prospects',
  {
    id: id(),
    status: text('status', { enum: PROSPECT_STATUSES }).notNull().default('new'),
    displayName: text('display_name').notNull(),
    primaryEmail: citext('primary_email'),
    headline: text('headline'),
    domains: text('domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Set once when this prospect merges into another. The surviving ID keeps working. */
    mergedInto: uuid('merged_into').references((): AnyPgColumn => prospects.id, {
      onDelete: 'restrict',
    }),
    expertUserId: uuid('expert_user_id').references(() => users.id, { onDelete: 'restrict' }),
    firstSeenAt: timestamptz('first_seen_at').notNull().defaultNow(),
    convertedAt: timestamptz('converted_at'),
    /** Null until the dedup job has compared this prospect with the others. */
    dedupCheckedAt: timestamptz('dedup_checked_at'),
    /** Personal fields cleared; the ID and merge history stay. */
    erasedAt: timestamptz('erased_at'),
    createdAt: createdAt(),
  },
  (t) => [
    check('prospects_status_check', inList('status', PROSPECT_STATUSES)),
    check('prospects_domains_check', normalizedTags('domains')),
    check('prospects_not_self_merged_check', sql`merged_into IS NULL OR merged_into <> id`),
    check(
      'prospects_converted_check',
      sql`(status = 'converted') = (expert_user_id IS NOT NULL)
        AND (expert_user_id IS NULL) = (converted_at IS NULL)`,
    ),
    check('prospects_display_name_check', sql`length(display_name) BETWEEN 1 AND 200`),
    uniqueIndex('prospects_expert_user_unique').on(t.expertUserId),
    index('prospects_merged_into_idx').on(t.mergedInto),
    index('prospects_status_idx').on(t.status),
    index('prospects_primary_email_idx').on(t.primaryEmail),
    index('prospects_dedup_pending_idx')
      .on(t.createdAt)
      .where(sql`dedup_checked_at IS NULL AND merged_into IS NULL`),
    // The prospects list: people only, newest first, and its name search.
    index('prospects_live_first_seen_idx')
      .on(t.firstSeenAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`merged_into IS NULL`),
    index('prospects_display_name_trgm_idx').using('gin', t.displayName.op('gin_trgm_ops')),
  ],
);

/** One row from one source. Inserted once; only erasure changes it. */
export const prospectSourceRecords = pgTable(
  'prospect_source_records',
  {
    id: id(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => prospectSources.id, { onDelete: 'restrict' }),
    /** The row's key within its source, so a re-import is a no-op. */
    sourceKey: text('source_key').notNull(),
    raw: jsonb('raw').notNull(),
    emailNorm: citext('email_norm'),
    linkedinSlug: text('linkedin_slug'),
    npi: text('npi'),
    orcid: text('orcid'),
    phoneE164: text('phone_e164'),
    fullNameNorm: text('full_name_norm'),
    employerNorm: text('employer_norm'),
    title: text('title'),
    domains: text('domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The prospect this record created. Follow `prospects.merged_into` to the person today. */
    personId: uuid('person_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('prospect_source_records_source_key_unique').on(t.sourceId, t.sourceKey),
    check('prospect_source_records_raw_check', jsonObject('raw')),
    check(
      'prospect_source_records_raw_size_check',
      sql`octet_length(raw::text) <= 20000 AND length(source_key) BETWEEN 1 AND 200`,
    ),
    check('prospect_source_records_npi_check', sql`npi IS NULL OR npi ~ '^[0-9]{10}$'`),
    check(
      'prospect_source_records_orcid_check',
      sql`orcid IS NULL OR orcid ~ '^[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{3}[0-9X]$'`,
    ),
    check(
      'prospect_source_records_phone_check',
      sql`phone_e164 IS NULL OR phone_e164 ~ '^\\+[0-9]{8,15}$'`,
    ),
    check('prospect_source_records_domains_check', normalizedTags('domains')),
    index('prospect_source_records_person_idx').on(t.personId),
    index('prospect_source_records_email_idx').on(t.emailNorm),
    index('prospect_source_records_linkedin_idx').on(t.linkedinSlug),
    index('prospect_source_records_npi_idx').on(t.npi),
    index('prospect_source_records_orcid_idx').on(t.orcid),
    index('prospect_source_records_phone_idx').on(t.phoneE164),
    index('prospect_source_records_name_trgm_idx').using('gin', t.fullNameNorm.op('gin_trgm_ops')),
  ],
);

/** The merge log. A prospect merges at most once, into a different prospect. */
export const prospectMerges = pgTable(
  'prospect_merges',
  {
    id: id(),
    fromId: uuid('from_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    toId: uuid('to_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    rule: text('rule', { enum: PROSPECT_MERGE_RULES }).notNull(),
    score: numeric('score', { precision: 5, scale: 4, mode: 'number' }).notNull(),
    /** Null means the dedup job. */
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    at: createdAt(),
  },
  (t) => [
    unique('prospect_merges_from_unique').on(t.fromId),
    check('prospect_merges_rule_check', inList('rule', PROSPECT_MERGE_RULES)),
    check('prospect_merges_distinct_check', sql`from_id <> to_id`),
    check('prospect_merges_score_check', sql`score >= 0 AND score <= 1`),
    index('prospect_merges_to_idx').on(t.toId),
    index('prospect_merges_actor_idx').on(t.actorUserId),
  ],
);

/** Pairs the matcher was unsure about (score 0.75–0.92). Ops merges or keeps them apart. */
export const prospectReviewPairs = pgTable(
  'prospect_review_pairs',
  {
    id: id(),
    /** The lower UUID of the pair. */
    prospectA: uuid('prospect_a')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    prospectB: uuid('prospect_b')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    score: numeric('score', { precision: 5, scale: 4, mode: 'number' }).notNull(),
    status: text('status', { enum: PROSPECT_REVIEW_STATUSES }).notNull().default('open'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    decidedAt: timestamptz('decided_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('prospect_review_pairs_pair_unique').on(t.prospectA, t.prospectB),
    check('prospect_review_pairs_order_check', sql`prospect_a < prospect_b`),
    check('prospect_review_pairs_status_check', inList('status', PROSPECT_REVIEW_STATUSES)),
    check('prospect_review_pairs_score_check', sql`score >= 0 AND score <= 1`),
    check('prospect_review_pairs_decided_check', sql`(status = 'open') = (decided_at IS NULL)`),
    index('prospect_review_pairs_b_idx').on(t.prospectB),
    index('prospect_review_pairs_decided_by_idx').on(t.decidedBy),
    index('prospect_review_pairs_open_idx')
      .on(t.createdAt)
      .where(sql`status = 'open'`),
  ],
);

/** Versioned outreach copy. Body is plain text with `{{variables}}`. */
export const outreachTemplates = pgTable(
  'outreach_templates',
  {
    key: text('key').notNull(),
    version: integer('version').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'outreach_templates_pk', columns: [t.key, t.version] }),
    check('outreach_templates_key_check', sql`key ~ '^[a-z][a-z0-9_]*\\.[a-z][a-z0-9_]*$'`),
    check('outreach_templates_version_check', sql`version > 0`),
    check(
      'outreach_templates_size_check',
      sql`length(subject) BETWEEN 1 AND 200 AND length(body) BETWEEN 1 AND 10000`,
    ),
  ],
);

/** One person in one campaign. The unique pair is the send guard against a second email. */
export const outreachEnrollments = pgTable(
  'outreach_enrollments',
  {
    id: id(),
    prospectId: uuid('prospect_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    campaign: text('campaign').notNull(),
    templateKey: text('template_key').notNull(),
    templateVersion: integer('template_version').notNull(),
    state: text('state', { enum: OUTREACH_ENROLLMENT_STATES }).notNull().default('queued'),
    /** sha256 of the invite token in the email. The token itself is never stored. */
    inviteTokenHash: text('invite_token_hash'),
    /** Set before the send starts, so a redelivery never sends twice. */
    sendAttemptedAt: timestamptz('send_attempted_at'),
    sendOutcome: text('send_outcome', { enum: OUTREACH_SEND_OUTCOMES }),
    sentAt: timestamptz('sent_at'),
    stopReason: text('stop_reason'),
    convertedAt: timestamptz('converted_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'outreach_enrollments_template_fk',
      columns: [t.templateKey, t.templateVersion],
      foreignColumns: [outreachTemplates.key, outreachTemplates.version],
    }).onDelete('restrict'),
    unique('outreach_enrollments_prospect_campaign_unique').on(t.prospectId, t.campaign),
    uniqueIndex('outreach_enrollments_token_unique').on(t.inviteTokenHash),
    check('outreach_enrollments_state_check', inList('state', OUTREACH_ENROLLMENT_STATES)),
    check('outreach_enrollments_token_check', sha256Hex('invite_token_hash')),
    check(
      'outreach_enrollments_outcome_check',
      sql`send_outcome IS NULL OR ${inList('send_outcome', OUTREACH_SEND_OUTCOMES)}`,
    ),
    check(
      'outreach_enrollments_stop_check',
      sql`(state = 'stopped') = (stop_reason IS NOT NULL)
        AND (stop_reason IS NULL OR ${identifierName('stop_reason')})`,
    ),
    check('outreach_enrollments_campaign_check', sql`length(btrim(campaign)) BETWEEN 1 AND 100`),
    check('outreach_enrollments_sent_check', sql`(sent_at IS NULL) OR send_outcome = 'accepted'`),
    index('outreach_enrollments_template_idx').on(t.templateKey, t.templateVersion),
    index('outreach_enrollments_created_by_idx').on(t.createdBy),
    index('outreach_enrollments_created_at_idx').on(t.createdAt.desc().nullsFirst()),
  ],
);

/**
 * Never contact again. Keyed by a hash of the normalized email, so it outlives
 * the prospect's erasure, or by prospect for people with no email.
 */
export const contactSuppressions = pgTable(
  'contact_suppressions',
  {
    id: id(),
    emailHash: text('email_hash'),
    prospectId: uuid('prospect_id').references(() => prospects.id, { onDelete: 'restrict' }),
    scope: text('scope', { enum: ['global'] })
      .notNull()
      .default('global'),
    reason: text('reason', { enum: CONTACT_SUPPRESSION_REASONS }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('contact_suppressions_email_unique').on(t.emailHash),
    uniqueIndex('contact_suppressions_prospect_unique').on(t.prospectId),
    check('contact_suppressions_hash_check', sha256Hex('email_hash')),
    check(
      'contact_suppressions_target_check',
      sql`email_hash IS NOT NULL OR prospect_id IS NOT NULL`,
    ),
    check('contact_suppressions_scope_check', inList('scope', ['global'])),
    check('contact_suppressions_reason_check', inList('reason', CONTACT_SUPPRESSION_REASONS)),
  ],
);

export type ProspectSource = typeof prospectSources.$inferSelect;
export type Prospect = typeof prospects.$inferSelect;
export type ProspectSourceRecord = typeof prospectSourceRecords.$inferSelect;
export type NewProspectSourceRecord = typeof prospectSourceRecords.$inferInsert;
export type ProspectMerge = typeof prospectMerges.$inferSelect;
export type OutreachEnrollment = typeof outreachEnrollments.$inferSelect;
