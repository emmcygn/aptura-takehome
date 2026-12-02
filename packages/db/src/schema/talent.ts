import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, inList, jsonObject, sha256Hex, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { files } from './files.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/*
 * Talent intelligence: what we read from each CV, the facts on an expert's
 * live profile, and project matching rules. Nothing erases the personal data
 * here yet, so the app refuses all erasure. The profiles module needs an
 * erasure hook before real people's data is used.
 */

export const CV_PARSE_STATUSES = [
  'queued',
  'processing',
  'ready',
  'superseded',
  'failed',
  'erased',
] as const;
export type CvParseStatus = (typeof CV_PARSE_STATUSES)[number];

/** The first seven are problems with the file itself. */
export const CV_PARSE_FAILURES = [
  'no_text',
  'encrypted',
  'corrupt',
  'type_mismatch',
  'too_large',
  'too_many_pages',
  'timeout',
  'file_missing',
  'unavailable',
  'daily_limit',
] as const;
export type CvParseFailure = (typeof CV_PARSE_FAILURES)[number];

/** Same values as `PROFILE_FIELDS` in the API's Talent types; a test compares them. */
export const TALENT_PROFILE_FIELDS = [
  'headline',
  'summary',
  'years_experience',
  'skills',
  'domains',
  'credentials',
  'experience',
  'education',
] as const;
export type TalentProfileField = (typeof TALENT_PROFILE_FIELDS)[number];

export const SUGGESTION_STATUSES = ['open', 'kept', 'replaced', 'added', 'superseded'] as const;
export const CREDENTIAL_DECISIONS = ['accepted', 'rejected', 'undone'] as const;
export type CredentialDecision = (typeof CREDENTIAL_DECISIONS)[number];

/** Changes to an expert's facts go up one revision at a time, so a stale edit is refused. */
export const talentProfiles = pgTable(
  'talent_profiles',
  {
    expertId: uuid('expert_id')
      .primaryKey()
      .references(() => expertProfiles.userId, { onDelete: 'cascade' }),
    revision: integer('revision').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [check('talent_profiles_revision_check', sql`revision >= 0`)],
);

/**
 * One row per accepted CV file. The row, its ID and its order never change when
 * it is retried. Claims count in the database, so a new queue message can never
 * give a file more attempts.
 */
export const cvParses = pgTable(
  'cv_parses',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    fileId: uuid('file_id').notNull(),
    /** First-attachment order. Zero or less: an older file added by recovery. */
    uploadOrder: integer('upload_order').notNull(),
    status: text('status', { enum: CV_PARSE_STATUSES }).notNull().default('queued'),
    failureCode: text('failure_code', { enum: CV_PARSE_FAILURES }),
    attemptsUsed: smallint('attempts_used').notNull().default(0),
    attemptsAllowed: smallint('attempts_allowed').notNull(),
    manualRetries: smallint('manual_retries').notNull().default(0),
    nextAttemptAt: timestamptz('next_attempt_at'),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamptz('lease_expires_at'),
    /** When recovery last queued a job for this row. */
    wokenAt: timestamptz('woken_at'),
    /** When the CV was accepted. "Present" in a CV means this date, also on a retry. */
    acceptedAt: timestamptz('accepted_at').notNull(),
    finishedAt: timestamptz('finished_at'),
    parserVersion: text('parser_version'),
    /** Normalised CV text. Evidence positions refer to it. */
    text: text('text'),
    truncated: boolean('truncated'),
    coverage: jsonb('coverage'),
    result: jsonb('result'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'cv_parses_file_owner_fk',
      columns: [t.fileId, t.expertId],
      foreignColumns: [files.id, files.ownerUserId],
    }).onDelete('restrict'),
    unique('cv_parses_expert_file_unique').on(t.expertId, t.fileId),
    unique('cv_parses_expert_order_unique').on(t.expertId, t.uploadOrder),
    // Target of the composite foreign keys below.
    unique('cv_parses_id_expert_unique').on(t.id, t.expertId),
    index('cv_parses_file_owner_idx').on(t.fileId, t.expertId),
    index('cv_parses_recovery_idx')
      .on(t.updatedAt, t.id)
      .where(sql`status IN ('queued', 'processing')`),
    check('cv_parses_status_check', inList('status', CV_PARSE_STATUSES)),
    check(
      'cv_parses_failure_code_check',
      sql`(status = 'failed') = (failure_code IS NOT NULL)
        AND (failure_code IS NULL OR ${inList('failure_code', CV_PARSE_FAILURES)})`,
    ),
    check(
      'cv_parses_attempts_check',
      sql`attempts_used >= 0 AND attempts_used <= attempts_allowed AND attempts_allowed <= 11
        AND manual_retries BETWEEN 0 AND 2`,
    ),
    check(
      'cv_parses_claim_check',
      sql`(status = 'processing') = (lease_token IS NOT NULL)
        AND (lease_token IS NULL) = (lease_expires_at IS NULL)`,
    ),
    check(
      'cv_parses_finished_check',
      sql`(status IN ('queued', 'processing')) = (finished_at IS NULL)`,
    ),
    check(
      'cv_parses_result_check',
      sql`
      CASE WHEN status IN ('ready', 'superseded')
        THEN text IS NOT NULL AND result IS NOT NULL AND parser_version IS NOT NULL
          AND truncated IS NOT NULL AND coverage IS NOT NULL
        ELSE text IS NULL AND result IS NULL AND parser_version IS NULL
          AND truncated IS NULL AND coverage IS NULL
      END`,
    ),
    check('cv_parses_schedule_check', sql`next_attempt_at IS NULL OR status = 'queued'`),
    check(
      'cv_parses_result_size_check',
      sql`(result IS NULL OR octet_length(result::text) <= 2000000)
        AND (coverage IS NULL OR octet_length(coverage::text) <= 100000)`,
    ),
    check('cv_parses_text_length_check', sql`text IS NULL OR length(text) <= 100000`),
    check(
      'cv_parses_result_object_check',
      sql`(result IS NULL OR ${jsonObject('result')}) AND (coverage IS NULL OR ${jsonObject('coverage')})`,
    ),
  ],
);

/** One row for each time we agreed to read a CV. Ten a day per expert, across every route. */
export const cvWorkGrants = pgTable(
  'cv_work_grants',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    parseId: uuid('parse_id').notNull(),
    kind: text('kind', { enum: ['initial', 'retry'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'cv_work_grants_parse_fk',
      columns: [t.parseId, t.expertId],
      foreignColumns: [cvParses.id, cvParses.expertId],
    }).onDelete('cascade'),
    check('cv_work_grants_kind_check', inList('kind', ['initial', 'retry'])),
    index('cv_work_grants_parse_idx').on(t.parseId, t.expertId),
    index('cv_work_grants_expert_idx').on(t.expertId, t.createdAt),
  ],
);

/**
 * The live profile, one row per field. Each value, and each item in a list,
 * carries its own source: which CV it came from, the quote, and whether the
 * expert has checked it. A parse never changes a protected field.
 */
export const profileFields = pgTable(
  'profile_fields',
  {
    expertId: uuid('expert_id')
      .notNull()
      .references(() => talentProfiles.expertId, { onDelete: 'cascade' }),
    field: text('field', { enum: TALENT_PROFILE_FIELDS }).notNull(),
    /** Shape depends on `field`: `profileFieldSchemas` in the API. `JSON_NULL` means no value. */
    value: jsonb('value').notNull(),
    /** Entered, edited, cleared or confirmed by the expert, or of unknown origin. */
    protected: boolean('protected').notNull(),
    /** The CV that last changed this field, if a CV did. */
    sourceParseId: uuid('source_parse_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.expertId, t.field] }),
    foreignKey({
      name: 'profile_fields_parse_fk',
      columns: [t.sourceParseId, t.expertId],
      foreignColumns: [cvParses.id, cvParses.expertId],
    }).onDelete('restrict'),
    check('profile_fields_field_check', inList('field', TALENT_PROFILE_FIELDS)),
    check('profile_fields_value_size_check', sql`octet_length(value::text) <= 2000000`),
    check('profile_fields_source_check', sql`protected OR source_parse_id IS NOT NULL`),
    index('profile_fields_parse_idx')
      .on(t.sourceParseId, t.expertId)
      .where(sql`source_parse_id IS NOT NULL`),
  ],
);

/** A newer CV disagrees with a protected field. The value is in that parse's result. */
export const profileSuggestions = pgTable(
  'profile_suggestions',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    parseId: uuid('parse_id').notNull(),
    field: text('field', { enum: TALENT_PROFILE_FIELDS }).notNull(),
    status: text('status', { enum: SUGGESTION_STATUSES }).notNull().default('open'),
    decidedAt: timestamptz('decided_at'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'profile_suggestions_parse_fk',
      columns: [t.parseId, t.expertId],
      foreignColumns: [cvParses.id, cvParses.expertId],
    }).onDelete('cascade'),
    unique('profile_suggestions_parse_field_unique').on(t.parseId, t.field),
    index('profile_suggestions_parse_idx').on(t.parseId, t.expertId),
    uniqueIndex('profile_suggestions_one_open_idx')
      .on(t.expertId, t.field)
      .where(sql`status = 'open'`),
    check('profile_suggestions_field_check', inList('field', TALENT_PROFILE_FIELDS)),
    check('profile_suggestions_status_check', inList('status', SUGGESTION_STATUSES)),
    check('profile_suggestions_decided_check', sql`(status = 'open') = (decided_at IS NULL)`),
  ],
);

/** Saved matching rules. A project without a row uses its own required tags. */
export const projectMatchRules = pgTable(
  'project_match_rules',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'restrict' }),
    /** A list of `Requirement`, read and checked as a whole by the API. */
    items: jsonb('items').notNull(),
    revision: integer('revision').notNull().default(1),
    updatedBy: uuid('updated_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('project_match_rules_items_check', sql`jsonb_typeof(items) = 'array'`),
    check('project_match_rules_revision_check', sql`revision >= 1`),
    index('project_match_rules_updated_by_idx').on(t.updatedBy),
  ],
);

/**
 * An ops decision about the evidence for one credential. Rows are only ever
 * added. The newest one for the fact's exact hash counts, so a review stops
 * counting when the fact or its evidence changes.
 */
export const credentialReviews = pgTable(
  'credential_reviews',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    tag: text('tag').notNull(),
    factHash: text('fact_hash').notNull(),
    parseId: uuid('parse_id'),
    decision: text('decision', { enum: CREDENTIAL_DECISIONS }).notNull(),
    reviewedBy: uuid('reviewed_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** When it was written. `now()` is when its transaction started, so it can be out of order. */
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    foreignKey({
      name: 'credential_reviews_parse_fk',
      columns: [t.parseId, t.expertId],
      foreignColumns: [cvParses.id, cvParses.expertId],
    }).onDelete('restrict'),
    check('credential_reviews_decision_check', inList('decision', CREDENTIAL_DECISIONS)),
    check('credential_reviews_fact_hash_check', sha256Hex('fact_hash')),
    check(
      'credential_reviews_tag_check',
      sql`tag <> '' AND tag = lower(btrim(tag)) AND length(tag) <= 80`,
    ),
    index('credential_reviews_fact_idx').on(t.expertId, t.tag, t.factHash, t.createdAt, t.id),
    index('credential_reviews_parse_idx')
      .on(t.parseId, t.expertId)
      .where(sql`parse_id IS NOT NULL`),
    index('credential_reviews_reviewed_by_idx').on(t.reviewedBy),
  ],
);

/** Where each CV recovery sweep got to, so a restart carries on from there. Holds only IDs. */
export const talentSweepPositions = pgTable('talent_sweep_positions', {
  name: text('name').primaryKey(),
  /** The last ID handled. Null means start from the beginning. */
  position: uuid('position'),
});

/** Saves JSON null. Drizzle turns a plain `null` into SQL NULL, which `value` refuses. */
export const JSON_NULL = sql`'null'::jsonb`;

export type CvParse = typeof cvParses.$inferSelect;
export type ProfileFieldRow = typeof profileFields.$inferSelect;
export type CredentialReviewRow = typeof credentialReviews.$inferSelect;
