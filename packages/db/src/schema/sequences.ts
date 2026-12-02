import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, identifierName, inList, sha256Hex, timestamptz } from './columns.js';
import { users } from './identity.js';
import { PROSPECT_STATUSES, prospects } from './outreach.js';
import { projects } from './projects.js';

/*
 * Outreach sequences and the email template builder (the outreach module,
 * docs/outbound.md). Behind OUTREACH_SEQUENCES, which is off by default: with it
 * off these tables exist but nothing reads or writes them.
 *
 * A builder template is a list of blocks (heading, text, button, divider, image,
 * footer). Every save inserts a new version; versions are never updated, so the
 * version a sent step used never changes. A sequence is an ordered list of steps,
 * each a template version and a delay in days. An enrollment is one person in one
 * sequence; a send is one step of one enrollment, inserted once.
 */

export const SEQUENCE_STATUSES = ['active', 'paused'] as const;
export type SequenceStatus = (typeof SEQUENCE_STATUSES)[number];

export const SEQUENCE_ENROLLMENT_STATES = ['active', 'sending', 'completed', 'stopped'] as const;
export type SequenceEnrollmentState = (typeof SEQUENCE_ENROLLMENT_STATES)[number];

export const SEQUENCE_SEND_OUTCOMES = ['accepted', 'not_accepted', 'unknown'] as const;
export type SequenceSendOutcome = (typeof SEQUENCE_SEND_OUTCOMES)[number];

/** A builder template. Its content lives in versions. */
export const outreachBuilderTemplates = pgTable(
  'outreach_builder_templates',
  {
    id: id(),
    name: text('name').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('outreach_builder_templates_name_unique').on(t.name),
    check('outreach_builder_templates_name_check', sql`length(btrim(name)) BETWEEN 1 AND 100`),
    index('outreach_builder_templates_created_by_idx').on(t.createdBy),
  ],
);

/**
 * One saved version: the blocks and the server-rendered HTML and text, with
 * `{{variables}}` still in place. Inserted once and never updated.
 */
export const outreachBuilderTemplateVersions = pgTable(
  'outreach_builder_template_versions',
  {
    id: id(),
    templateId: uuid('template_id').notNull(),
    version: integer('version').notNull(),
    subject: text('subject').notNull(),
    blocks: jsonb('blocks').notNull(),
    html: text('html').notNull(),
    text: text('text').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'outreach_builder_versions_template_fk',
      columns: [t.templateId],
      foreignColumns: [outreachBuilderTemplates.id],
    }).onDelete('restrict'),
    unique('outreach_builder_template_versions_unique').on(t.templateId, t.version),
    check('outreach_builder_template_versions_version_check', sql`version > 0`),
    check(
      'outreach_builder_template_versions_size_check',
      sql`length(subject) BETWEEN 1 AND 200 AND jsonb_typeof(blocks) = 'array'
        AND octet_length(blocks::text) <= 50000 AND length(html) <= 100000
        AND length(text) <= 50000`,
    ),
    index('outreach_builder_template_versions_created_by_idx').on(t.createdBy),
  ],
);

/** An ordered list of steps with stop rules. */
export const outreachSequences = pgTable(
  'outreach_sequences',
  {
    id: id(),
    name: text('name').notNull(),
    status: text('status', { enum: SEQUENCE_STATUSES }).notNull().default('active'),
    /** Set when the sequence asks people to work on one project (`{{projectName}}`). */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'restrict' }),
    /** Never send more than this many steps to one person, whatever the step list says. */
    maxSteps: integer('max_steps').notNull(),
    /** Quiet hours in the person's own time zone, when it is known. Start may be after end. */
    quietStartHour: integer('quiet_start_hour'),
    quietEndHour: integer('quiet_end_hour'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('outreach_sequences_name_unique').on(t.name),
    check('outreach_sequences_name_check', sql`length(btrim(name)) BETWEEN 1 AND 100`),
    check('outreach_sequences_status_check', inList('status', SEQUENCE_STATUSES)),
    check('outreach_sequences_max_steps_check', sql`max_steps BETWEEN 1 AND 10`),
    check(
      'outreach_sequences_quiet_check',
      sql`(quiet_start_hour IS NULL) = (quiet_end_hour IS NULL)
        AND (quiet_start_hour IS NULL OR (quiet_start_hour BETWEEN 0 AND 23
          AND quiet_end_hour BETWEEN 0 AND 23 AND quiet_start_hour <> quiet_end_hour))`,
    ),
    index('outreach_sequences_project_idx').on(t.projectId),
    index('outreach_sequences_created_by_idx').on(t.createdBy),
  ],
);

/** One step: a pinned template version, sent `delay_days` after the previous step. */
export const outreachSequenceSteps = pgTable(
  'outreach_sequence_steps',
  {
    id: id(),
    sequenceId: uuid('sequence_id').notNull(),
    position: integer('position').notNull(),
    templateVersionId: uuid('template_version_id').notNull(),
    delayDays: integer('delay_days').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'outreach_sequence_steps_sequence_fk',
      columns: [t.sequenceId],
      foreignColumns: [outreachSequences.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'outreach_sequence_steps_version_fk',
      columns: [t.templateVersionId],
      foreignColumns: [outreachBuilderTemplateVersions.id],
    }).onDelete('restrict'),
    unique('outreach_sequence_steps_position_unique').on(t.sequenceId, t.position),
    check('outreach_sequence_steps_position_check', sql`position BETWEEN 1 AND 10`),
    check('outreach_sequence_steps_delay_check', sql`delay_days BETWEEN 0 AND 60`),
    index('outreach_sequence_steps_template_version_idx').on(t.templateVersionId),
  ],
);

/** One person in one sequence. */
export const outreachSequenceEnrollments = pgTable(
  'outreach_sequence_enrollments',
  {
    id: id(),
    sequenceId: uuid('sequence_id').notNull(),
    prospectId: uuid('prospect_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    state: text('state', { enum: SEQUENCE_ENROLLMENT_STATES }).notNull().default('active'),
    /** The position of the next step to send. */
    nextStep: integer('next_step').notNull().default(1),
    /** When the next step is due. Null unless active. */
    nextDueAt: timestamptz('next_due_at'),
    /** An IANA zone for quiet hours, when the person's location gives one. */
    timeZone: text('time_zone'),
    stopReason: text('stop_reason'),
    enrolledBy: uuid('enrolled_by').references(() => users.id, { onDelete: 'restrict' }),
    enrolledAt: createdAt(),
    endedAt: timestamptz('ended_at'),
  },
  (t) => [
    foreignKey({
      name: 'outreach_sequence_enrollments_sequence_fk',
      columns: [t.sequenceId],
      foreignColumns: [outreachSequences.id],
    }).onDelete('restrict'),
    unique('outreach_sequence_enrollments_unique').on(t.sequenceId, t.prospectId),
    check('outreach_sequence_enrollments_state_check', inList('state', SEQUENCE_ENROLLMENT_STATES)),
    check(
      'outreach_sequence_enrollments_stop_check',
      sql`(state = 'stopped') = (stop_reason IS NOT NULL)
        AND (stop_reason IS NULL OR ${identifierName('stop_reason')})`,
    ),
    check(
      'outreach_sequence_enrollments_due_check',
      sql`(state = 'active') = (next_due_at IS NOT NULL)
        AND (state IN ('completed', 'stopped')) = (ended_at IS NOT NULL)`,
    ),
    check('outreach_sequence_enrollments_step_check', sql`next_step BETWEEN 1 AND 11`),
    check(
      'outreach_sequence_enrollments_zone_check',
      sql`time_zone IS NULL OR time_zone ~ '^[A-Za-z_]+(/[A-Za-z_+-]+)*$'`,
    ),
    index('outreach_sequence_enrollments_prospect_idx').on(t.prospectId),
    index('outreach_sequence_enrollments_enrolled_by_idx').on(t.enrolledBy),
    // A sequence's enrolments, newest first.
    index('outreach_sequence_enrollments_sequence_enrolled_idx').on(
      t.sequenceId,
      t.enrolledAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('outreach_sequence_enrollments_due_idx')
      .on(t.nextDueAt)
      .where(sql`state = 'active'`),
  ],
);

/** One step of one enrollment. Inserted once, before the job is queued. */
export const outreachSequenceSends = pgTable(
  'outreach_sequence_sends',
  {
    id: id(),
    enrollmentId: uuid('enrollment_id').notNull(),
    position: integer('position').notNull(),
    templateVersionId: uuid('template_version_id').notNull(),
    /** The person at queue time, for the once-a-day rule across sequences. */
    prospectId: uuid('prospect_id')
      .notNull()
      .references(() => prospects.id, { onDelete: 'restrict' }),
    queuedAt: createdAt(),
    /** sha256 of the invite token in this email. The token itself is never stored. */
    inviteTokenHash: text('invite_token_hash'),
    /** Set before the send starts, so a redelivery never sends twice. */
    sendAttemptedAt: timestamptz('send_attempted_at'),
    sendOutcome: text('send_outcome', { enum: SEQUENCE_SEND_OUTCOMES }),
    sentAt: timestamptz('sent_at'),
    /** First time the invite link was opened. */
    linkOpenedAt: timestamptz('link_opened_at'),
  },
  (t) => [
    foreignKey({
      name: 'outreach_sequence_sends_enrollment_fk',
      columns: [t.enrollmentId],
      foreignColumns: [outreachSequenceEnrollments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'outreach_sequence_sends_version_fk',
      columns: [t.templateVersionId],
      foreignColumns: [outreachBuilderTemplateVersions.id],
    }).onDelete('restrict'),
    unique('outreach_sequence_sends_step_unique').on(t.enrollmentId, t.position),
    uniqueIndex('outreach_sequence_sends_token_unique').on(t.inviteTokenHash),
    check('outreach_sequence_sends_token_check', sha256Hex('invite_token_hash')),
    check(
      'outreach_sequence_sends_outcome_check',
      sql`send_outcome IS NULL OR ${inList('send_outcome', SEQUENCE_SEND_OUTCOMES)}`,
    ),
    check(
      'outreach_sequence_sends_sent_check',
      sql`sent_at IS NULL OR send_outcome IS NOT DISTINCT FROM 'accepted'`,
    ),
    index('outreach_sequence_sends_template_version_idx').on(t.templateVersionId),
    index('outreach_sequence_sends_prospect_idx').on(t.prospectId, t.queuedAt),
  ],
);

/** A named prospect filter ops can enroll from again. */
export const outreachSavedFilters = pgTable(
  'outreach_saved_filters',
  {
    id: id(),
    name: text('name').notNull(),
    search: text('search'),
    status: text('status', { enum: PROSPECT_STATUSES }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('outreach_saved_filters_name_unique').on(t.name),
    check('outreach_saved_filters_name_check', sql`length(btrim(name)) BETWEEN 1 AND 100`),
    check('outreach_saved_filters_search_check', sql`search IS NULL OR length(search) <= 100`),
    check(
      'outreach_saved_filters_status_check',
      sql`status IS NULL OR ${inList('status', PROSPECT_STATUSES)}`,
    ),
    index('outreach_saved_filters_created_by_idx').on(t.createdBy),
  ],
);

export type OutreachSequence = typeof outreachSequences.$inferSelect;
export type OutreachSequenceEnrollment = typeof outreachSequenceEnrollments.$inferSelect;
export type OutreachSequenceSend = typeof outreachSequenceSends.$inferSelect;
export type OutreachBuilderTemplateVersion = typeof outreachBuilderTemplateVersions.$inferSelect;
