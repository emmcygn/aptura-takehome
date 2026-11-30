import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import {
  APPLICATION_STATUSES,
  APPLICATION_STEP_STATES,
  STEP_KINDS,
  STEP_RESULT_STATUSES,
} from '../enums.js';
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
    /** Set with every status change; every ops queue sorts by it. */
    statusChangedAt: timestamptz('status_changed_at').notNull().defaultNow(),
    submittedAt: timestamptz('submitted_at'),
    decidedAt: timestamptz('decided_at'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    declineReason: text('decline_reason'),
    withdrawnAt: timestamptz('withdrawn_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('applications_expert_job_unique').on(t.expertId, t.jobId),
    check('applications_status_check', inList('status', APPLICATION_STATUSES)),
    check(
      'applications_submitted_at_check',
      sql`status IN ('draft', 'withdrawn') OR submitted_at IS NOT NULL`,
    ),
    index('applications_job_pipeline_idx').on(t.jobId, t.status, t.statusChangedAt),
    index('applications_status_queue_idx').on(t.status, t.statusChangedAt),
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
    applicationId: uuid('application_id')
      .notNull()
      .references(() => applications.id, { onDelete: 'cascade' }),
    jobStepId: uuid('job_step_id')
      .notNull()
      .references(() => jobSteps.id, { onDelete: 'restrict' }),
    status: text('status', { enum: APPLICATION_STEP_STATES }).notNull().default('locked'),
    /** True when an earlier result (expert_step_results) satisfied the step. */
    carriedOver: boolean('carried_over').notNull().default(false),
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
    unique('application_steps_application_step_unique').on(t.applicationId, t.jobStepId),
    check('application_steps_status_check', inList('status', APPLICATION_STEP_STATES)),
    check('application_steps_score_check', scoreRange('score')),
    index('application_steps_job_step_id_idx').on(t.jobStepId),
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
    /** The application in which the result was earned. */
    sourceApplicationId: uuid('source_application_id').references(() => applications.id, {
      onDelete: 'set null',
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('expert_step_results_expert_step_unique')
      .on(t.expertId, t.kind, t.assessmentId)
      .nullsNotDistinct(),
    check('expert_step_results_kind_check', inList('kind', STEP_KINDS)),
    check('expert_step_results_status_check', inList('status', STEP_RESULT_STATUSES)),
    check('expert_step_results_assessment_check', assessmentIffAssessmentKind()),
    check('expert_step_results_score_check', scoreRange('score')),
    check('expert_step_results_expiry_check', sql`expires_at IS NULL OR expires_at > decided_at`),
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
