import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  APPLICATION_STATUSES,
  APPLICATION_STEP_STATES,
  STEP_KINDS,
  STEP_RESULT_STATUSES,
} from '../enums.js';
import { assessmentTimestampRange } from './assessment-timestamps.js';
import { assessmentAttempts } from './assessment-attempts.js';
import { assessments } from './assessments.js';
import {
  assessmentIffAssessmentKind,
  createdAt,
  id,
  inList,
  score,
  scoreRange,
  timestamptz,
  updatedAt,
} from './columns.js';
import { expertProfiles } from './experts.js';
import { files } from './files.js';
import { users } from './identity.js';
import { jobSteps, jobs } from './jobs.js';

/** One expert's candidacy for one job. At most one per (expert, job). */
export const applications = pgTable(
  'applications',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'restrict' }),
    status: text('status', { enum: APPLICATION_STATUSES }).notNull().default('draft'),
    /**
     * When `status` last changed; every ops queue sorts by it. A trigger sets
     * it on a status change unless the writer sets it in the same statement.
     */
    statusChangedAt: timestamptz('status_changed_at').notNull().defaultNow(),
    submittedAt: timestamptz('submitted_at'),
    /** The exact CV selected at first submission. */
    cvFileId: uuid('cv_file_id'),
    decidedAt: timestamptz('decided_at'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    declineReason: text('decline_reason'),
    withdrawnAt: timestamptz('withdrawn_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('applications_expert_job_unique').on(t.expertId, t.jobId),
    // Targets of composite foreign keys: children that repeat job_id or
    // expert_id are forced to agree with the application they cite.
    unique('applications_id_job_unique').on(t.id, t.jobId),
    unique('applications_id_expert_unique').on(t.id, t.expertId),
    foreignKey({
      name: 'applications_cv_file_owner_fk',
      columns: [t.cvFileId, t.expertId],
      foreignColumns: [files.id, files.ownerUserId],
    }).onDelete('restrict'),
    index('applications_cv_file_idx')
      .on(t.cvFileId, t.expertId)
      .where(sql`cv_file_id IS NOT NULL`),
    check('applications_status_check', inList('status', APPLICATION_STATUSES)),
    check(
      'applications_submitted_at_check',
      sql`status IN ('draft', 'withdrawn') OR submitted_at IS NOT NULL`,
    ),
    check(
      'applications_withdrawn_at_check',
      sql`status <> 'withdrawn' OR withdrawn_at IS NOT NULL`,
    ),
    check('applications_decided_at_check', sql`status <> 'declined' OR decided_at IS NOT NULL`),
    index('applications_job_pipeline_idx').on(t.jobId, t.status, t.statusChangedAt),
    index('applications_status_queue_idx').on(t.status, t.statusChangedAt),
    // Experts in review: every application, newest change first.
    index('applications_review_order_idx').on(
      t.statusChangedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    // The stuck board: open applications, longest wait first.
    index('applications_board_idx')
      .on(t.statusChangedAt, t.id)
      .where(
        sql`status IN ('draft', 'submitted', 'in_assessment', 'passed', 'offered', 'onboarding', 'ready', 'staffed', 'declined')`,
      ),
    // An expert's own applications, newest first.
    index('applications_expert_created_idx').on(
      t.expertId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('applications_decided_by_idx')
      .on(t.decidedBy)
      .where(sql`decided_by IS NOT NULL`),
  ],
);

export type Application = typeof applications.$inferSelect;
export type NewApplication = typeof applications.$inferInsert;

/** The state of one job step for one application. */
export const applicationSteps = pgTable(
  'application_steps',
  {
    id: id(),
    applicationId: uuid('application_id').notNull(),
    /**
     * Repeated from the application and from the job step, and tied to both by
     * composite foreign keys: a step can only belong to the application's job.
     */
    jobId: uuid('job_id').notNull(),
    jobStepId: uuid('job_step_id').notNull(),
    status: text('status', { enum: APPLICATION_STEP_STATES }).notNull().default('locked'),
    /** When `status` last changed (trigger, as on applications). Drives "who is stuck". */
    statusChangedAt: timestamptz('status_changed_at').notNull().defaultNow(),
    /** True when an earlier result (expert_step_results) satisfied the step. */
    carriedOver: boolean('carried_over').notNull().default(false),
    // Preserve the decision a closed step used, even after projection replacement.
    resultAttemptId: uuid('result_attempt_id').references(
      (): AnyPgColumn => assessmentAttempts.id,
      {
        onDelete: 'restrict',
      },
    ),
    resultBaselineId: uuid('result_baseline_id'),
    score: score('score'),
    startedAt: timestamptz('started_at'),
    /** Set while `in_progress` when the expert is done and ops must review. */
    submittedAt: timestamptz('submitted_at'),
    completedAt: timestamptz('completed_at'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'restrict' }),
    reviewedAt: timestamptz('reviewed_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'application_steps_application_fk',
      columns: [t.applicationId, t.jobId],
      foreignColumns: [applications.id, applications.jobId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'application_steps_job_step_fk',
      columns: [t.jobStepId, t.jobId],
      foreignColumns: [jobSteps.id, jobSteps.jobId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'application_steps_result_baseline_fk',
      columns: [t.resultBaselineId],
      foreignColumns: [assessmentResultBaselines.id],
    }).onDelete('restrict'),
    // One row per job step per application. job_id is implied by
    // application_id; it sits in the key so the index also serves the FK.
    unique('application_steps_application_step_unique').on(t.applicationId, t.jobId, t.jobStepId),
    // Target of the composite foreign key from assessment_attempts.
    unique('application_steps_id_application_unique').on(t.id, t.applicationId),
    check('application_steps_status_check', inList('status', APPLICATION_STEP_STATES)),
    check('application_steps_score_check', scoreRange('score')),
    check('application_steps_carried_over_check', sql`NOT carried_over OR status = 'passed'`),
    check(
      'application_steps_result_source_check',
      sql`num_nonnulls(result_attempt_id, result_baseline_id) <= 1`,
    ),
    index('application_steps_result_attempt_idx')
      .on(t.resultAttemptId)
      .where(sql`result_attempt_id IS NOT NULL`),
    index('application_steps_result_baseline_idx')
      .on(t.resultBaselineId)
      .where(sql`result_baseline_id IS NOT NULL`),
    index('application_steps_job_step_idx').on(t.jobStepId, t.jobId),
    // "Who is stuck": the oldest steps waiting on the expert or on ops.
    index('application_steps_waiting_idx')
      .on(t.status, t.statusChangedAt)
      .where(sql`status IN ('available', 'in_progress')`),
    index('application_steps_reviewed_by_idx')
      .on(t.reviewedBy)
      .where(sql`reviewed_by IS NOT NULL`),
    index('application_steps_review_queue_idx')
      .on(t.submittedAt)
      .where(sql`status = 'in_progress' AND submitted_at IS NOT NULL`),
  ],
);

export type ApplicationStep = typeof applicationSteps.$inferSelect;
export type NewApplicationStep = typeof applicationSteps.$inferInsert;

/**
 * The current outcome of a step per expert, independent of any application.
 * A new application copies passed, unexpired results: that is the carry-over
 * behind one-click re-apply. One row per (expert, kind, assessment); upsert it.
 */
export const expertStepResults = pgTable(
  'expert_step_results',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    kind: text('kind', { enum: STEP_KINDS }).notNull(),
    assessmentId: uuid('assessment_id').references(() => assessments.id, { onDelete: 'restrict' }),
    status: text('status', { enum: STEP_RESULT_STATUSES }).notNull(),
    score: score('score'),
    decidedAt: timestamptz('decided_at').notNull().defaultNow(),
    /** Null means the result never expires. */
    expiresAt: timestamptz('expires_at'),
    sourceAttemptId: uuid('source_attempt_id'),
    sourceBaselineId: uuid('source_baseline_id'),
    /** The application in which the result was earned. */
    sourceApplicationId: uuid('source_application_id').references(() => applications.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'expert_step_results_source_attempt_fk',
      columns: [t.sourceAttemptId],
      foreignColumns: [assessmentAttempts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'expert_step_results_source_baseline_fk',
      columns: [t.sourceBaselineId],
      foreignColumns: [assessmentResultBaselines.id],
    }).onDelete('restrict'),
    unique('expert_step_results_expert_step_unique')
      .on(t.expertId, t.kind, t.assessmentId)
      .nullsNotDistinct(),
    assessmentTimestampRange('expert_step_results', 'decided_at'),
    assessmentTimestampRange('expert_step_results', 'expires_at'),
    check('expert_step_results_kind_check', inList('kind', STEP_KINDS)),
    check('expert_step_results_status_check', inList('status', STEP_RESULT_STATUSES)),
    check('expert_step_results_assessment_check', assessmentIffAssessmentKind()),
    check('expert_step_results_score_check', scoreRange('score')),
    check('expert_step_results_expiry_check', sql`expires_at IS NULL OR expires_at > decided_at`),
    check(
      'expert_step_results_source_check',
      sql`num_nonnulls(source_attempt_id, source_baseline_id) = CASE WHEN assessment_id IS NULL THEN 0 ELSE 1 END`,
    ),
    index('expert_step_results_attempt_idx')
      .on(t.sourceAttemptId)
      .where(sql`source_attempt_id IS NOT NULL`),
    index('expert_step_results_baseline_idx')
      .on(t.sourceBaselineId)
      .where(sql`source_baseline_id IS NOT NULL`),
    index('expert_step_results_assessment_score_idx')
      .on(t.assessmentId, t.score.desc().nullsFirst())
      .where(sql`status = 'passed' AND assessment_id IS NOT NULL`),
    index('expert_step_results_assessment_id_idx')
      .on(t.assessmentId)
      .where(sql`assessment_id IS NOT NULL`),
    index('expert_step_results_source_application_idx')
      .on(t.sourceApplicationId)
      .where(sql`source_application_id IS NOT NULL`),
  ],
);

export type ExpertStepResult = typeof expertStepResults.$inferSelect;
export type NewExpertStepResult = typeof expertStepResults.$inferInsert;

/** A pre-attempt-origin result, retained even when its projection is replaced. */
export const assessmentResultBaselines = pgTable(
  'assessment_result_baselines',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: ['assessment', 'project_test'] }).notNull(),
    status: text('status', { enum: STEP_RESULT_STATUSES }).notNull(),
    score: score('score'),
    decidedAt: timestamptz('decided_at').notNull(),
    expiresAt: timestamptz('expires_at'),
    sourceApplicationId: uuid('source_application_id'),
    createdAt: createdAt(),
    updatedAt: timestamptz('updated_at').notNull(),
  },
  (t) => [
    foreignKey({
      name: 'assessment_result_baselines_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    unique('assessment_result_baselines_key_unique').on(t.expertId, t.assessmentId, t.kind),
    assessmentTimestampRange('assessment_result_baselines', 'decided_at'),
    assessmentTimestampRange('assessment_result_baselines', 'expires_at'),
    check('assessment_result_baselines_kind_check', inList('kind', ['assessment', 'project_test'])),
    check('assessment_result_baselines_status_check', inList('status', STEP_RESULT_STATUSES)),
    check('assessment_result_baselines_score_check', scoreRange('score')),
    check(
      'assessment_result_baselines_expiry_check',
      sql`expires_at IS NULL OR expires_at > decided_at`,
    ),
    index('assessment_result_baselines_assessment_idx').on(t.assessmentId),
  ],
);
