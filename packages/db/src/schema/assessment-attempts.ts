import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { ATTEMPT_STATUSES } from '../enums.js';
import { applicationSteps, applications } from './applications.js';
import { assessmentTimestampRange } from './assessment-timestamps.js';
import { assessmentVersions } from './assessments.js';
import { createdAt, id, inList, score, scoreRange, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/** One sitting of one assessment version by one expert. */
export const assessmentAttempts = pgTable(
  'assessment_attempts',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    /**
     * Repeated from the version (and kept equal to it by the composite foreign
     * key) so attempt numbers can be unique per expert per assessment.
     */
    assessmentId: uuid('assessment_id').notNull(),
    assessmentVersionId: uuid('assessment_version_id').notNull(),
    /** The application step this attempt is for. Null for project-level tests. */
    applicationStepId: uuid('application_step_id'),
    /**
     * The application of that step; set together with `application_step_id`.
     * Two composite foreign keys use it to force step, application and expert
     * to agree, so an attempt cannot land on another expert's record.
     */
    applicationId: uuid('application_id'),
    /** Set for project-level tests run during staffing. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'restrict' }),
    /** 1, 2, 3… per expert per assessment, across versions. */
    attemptNumber: smallint('attempt_number').notNull(),
    status: text('status', { enum: ATTEMPT_STATUSES }).notNull().default('in_progress'),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    dueAt: timestamptz('due_at'),
    submittedAt: timestamptz('submitted_at'),
    gradedAt: timestamptz('graded_at'),
    awaiting: text('awaiting', { enum: ['expert', 'system', 'ops'] }),
    endReason: text('end_reason', {
      enum: ['handed_in', 'time_limit', 'access_ended', 'ops_ended', 'consent_withdrawn', 'erased'],
    }),
    /** Null on open attempts and imported terminal rows with no known end. */
    endedAt: timestamptz('ended_at'),
    failureCode: text('failure_code', { enum: ['marking_failed', 'recording_failed'] }),
    /** Machine grade. */
    autoScore: score('auto_score'),
    /** Grade after ops review; equals `auto_score` when nobody overrides it. */
    finalScore: score('final_score'),
    passed: boolean('passed'),
    /** The expert's answers; shape follows the version's content. */
    responses: jsonb('responses')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Per-question grading detail and model feedback. */
    grading: jsonb('grading'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'restrict' }),
    reviewedAt: timestamptz('reviewed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'assessment_attempts_version_fk',
      columns: [t.assessmentVersionId, t.assessmentId],
      foreignColumns: [assessmentVersions.id, assessmentVersions.assessmentId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'assessment_attempts_application_step_fk',
      columns: [t.applicationStepId, t.applicationId],
      foreignColumns: [applicationSteps.id, applicationSteps.applicationId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'assessment_attempts_application_fk',
      columns: [t.applicationId, t.expertId],
      foreignColumns: [applications.id, applications.expertId],
    }).onDelete('restrict'),
    // A composite foreign key is not checked while one of its columns is null.
    assessmentTimestampRange('assessment_attempts', 'started_at'),
    assessmentTimestampRange('assessment_attempts', 'due_at'),
    assessmentTimestampRange('assessment_attempts', 'submitted_at'),
    assessmentTimestampRange('assessment_attempts', 'graded_at'),
    assessmentTimestampRange('assessment_attempts', 'ended_at'),
    assessmentTimestampRange('assessment_attempts', 'created_at'),
    check(
      'assessment_attempts_application_pair_check',
      sql`(application_step_id IS NULL) = (application_id IS NULL)`,
    ),
    unique('assessment_attempts_number_unique').on(t.expertId, t.assessmentId, t.attemptNumber),
    uniqueIndex('assessment_attempts_one_open_idx')
      .on(t.expertId, t.assessmentId)
      .where(sql`status = 'in_progress'`),
    check('assessment_attempts_status_check', inList('status', ATTEMPT_STATUSES)),
    check('assessment_attempts_number_check', sql`attempt_number >= 1`),
    check('assessment_attempts_auto_score_check', scoreRange('auto_score')),
    check('assessment_attempts_final_score_check', scoreRange('final_score')),
    check(
      'assessment_attempts_graded_check',
      sql`status <> 'graded' OR (final_score IS NOT NULL AND passed IS NOT NULL AND graded_at IS NOT NULL)`,
    ),
    check(
      'assessment_attempts_progress_check',
      sql`CASE
        WHEN status = 'in_progress' THEN
          awaiting IS NOT NULL AND awaiting IN ('expert', 'system') AND end_reason IS NULL
          AND ended_at IS NULL AND failure_code IS NULL
        WHEN status = 'submitted' THEN
          awaiting IS NOT NULL AND awaiting IN ('system', 'ops') AND end_reason IS NOT NULL
          AND end_reason IN ('handed_in', 'time_limit') AND ended_at IS NOT NULL
          AND (failure_code IS NULL OR (awaiting = 'ops' AND failure_code IN ('marking_failed', 'recording_failed')))
        WHEN status = 'graded' OR (status = 'expired' AND passed IS NOT NULL AND graded_at IS NOT NULL) THEN
          awaiting IS NULL AND end_reason IS NOT NULL AND end_reason IN ('handed_in', 'time_limit')
          AND (status = 'expired' OR ended_at IS NOT NULL) AND failure_code IS NULL
        WHEN status = 'expired' THEN
          awaiting IS NULL AND end_reason IS NOT NULL
          AND end_reason IN ('time_limit', 'access_ended', 'ops_ended', 'consent_withdrawn', 'erased')
          AND failure_code IS NULL
        ELSE awaiting IS NULL AND failure_code IS NULL
          AND (end_reason IS NULL OR end_reason IN ('handed_in', 'time_limit', 'access_ended', 'ops_ended', 'consent_withdrawn', 'erased'))
      END`,
    ),
    index('assessment_attempts_version_idx').on(t.assessmentVersionId, t.assessmentId),
    check(
      'assessment_attempts_submitted_at_check',
      sql`status NOT IN ('submitted', 'graded') OR submitted_at IS NOT NULL`,
    ),
    index('assessment_attempts_application_step_idx')
      .on(t.applicationStepId, t.applicationId)
      .where(sql`application_step_id IS NOT NULL`),
    index('assessment_attempts_application_idx')
      .on(t.applicationId, t.expertId)
      .where(sql`application_id IS NOT NULL`),
    index('assessment_attempts_project_id_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
    index('assessment_attempts_reviewed_by_idx')
      .on(t.reviewedBy)
      .where(sql`reviewed_by IS NOT NULL`),
    index('assessment_attempts_grading_queue_idx')
      .on(t.submittedAt)
      .where(sql`status = 'submitted'`),
    // An expert's own attempts, newest first.
    index('assessment_attempts_expert_started_idx').on(
      t.expertId,
      t.startedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
  ],
);

export type AssessmentAttempt = typeof assessmentAttempts.$inferSelect;
export type NewAssessmentAttempt = typeof assessmentAttempts.$inferInsert;
