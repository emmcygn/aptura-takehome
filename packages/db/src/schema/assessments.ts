import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { ASSESSMENT_KINDS, ASSESSMENT_STATUSES } from '../enums.js';
import { createdAt, id, inList, score, timestamptz, updatedAt } from './columns.js';
import { users } from './identity.js';

/** The stable identity of an assessment ("SQL quiz"). Jobs point here. */
export const assessments = pgTable(
  'assessments',
  {
    id: id(),
    kind: text('kind', { enum: ASSESSMENT_KINDS }).notNull(),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status', { enum: ASSESSMENT_STATUSES }).notNull().default('draft'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('assessments_kind_check', inList('kind', ASSESSMENT_KINDS)),
    check('assessments_status_check', inList('status', ASSESSMENT_STATUSES)),
    check('assessments_title_not_blank_check', sql`length(btrim(title)) > 0`),
    index('assessments_created_by_idx').on(t.createdBy),
  ],
);

export type Assessment = typeof assessments.$inferSelect;
export type NewAssessment = typeof assessments.$inferInsert;

/**
 * The content and rules of an assessment at a point in time. Immutable once
 * `published_at` is set (trigger), so a score always refers to the questions
 * and pass mark the expert actually saw.
 */
export const assessmentVersions = pgTable(
  'assessment_versions',
  {
    id: id(),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** Questions, prompts, rubric. Shape depends on the assessment kind. */
    content: jsonb('content').notNull(),
    passScore: score('pass_score').notNull(),
    /** The attempt limit. Null means unlimited. Counted across versions. */
    maxAttempts: smallint('max_attempts'),
    retakeCooldownHours: integer('retake_cooldown_hours'),
    timeLimitSeconds: integer('time_limit_seconds'),
    /** How long a pass carries over to later applications. Null means forever. */
    resultValidDays: integer('result_valid_days'),
    /**
     * When true, a handed-in attempt waits for an ops review: no pass or fail
     * is saved or shown until ops releases it.
     */
    holdResultsForReview: boolean('hold_results_for_review').notNull().default(false),
    /** Null while the version is a draft. */
    publishedAt: timestamptz('published_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('assessment_versions_assessment_version_unique').on(t.assessmentId, t.version),
    // Target of the composite foreign key from assessment_attempts.
    unique('assessment_versions_id_assessment_unique').on(t.id, t.assessmentId),
    check('assessment_versions_version_check', sql`version >= 1`),
    check('assessment_versions_pass_score_check', sql`pass_score >= 0 AND pass_score <= 100`),
    check('assessment_versions_max_attempts_check', sql`max_attempts IS NULL OR max_attempts >= 1`),
    check(
      'assessment_versions_cooldown_check',
      sql`retake_cooldown_hours IS NULL OR retake_cooldown_hours >= 0`,
    ),
    check(
      'assessment_versions_time_limit_check',
      sql`time_limit_seconds IS NULL OR time_limit_seconds > 0`,
    ),
    check(
      'assessment_versions_valid_days_check',
      sql`result_valid_days IS NULL OR result_valid_days > 0`,
    ),
    index('assessment_versions_created_by_idx').on(t.createdBy),
  ],
);

export type AssessmentVersion = typeof assessmentVersions.$inferSelect;
export type NewAssessmentVersion = typeof assessmentVersions.$inferInsert;
