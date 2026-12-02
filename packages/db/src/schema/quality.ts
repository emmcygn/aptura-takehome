import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, id, identifierName, inList, jsonObject, timestamptz } from './columns.js';
import { users } from './identity.js';
import { projectAssignments } from './staffing.js';

/*
 * Expert quality (the quality module). Ops reviews each assignment; the
 * scoring rules in `@aptura/domain` (quality.ts) turn the work samples, the
 * AI assessor's grades and the ops review into a re-staff tier. Ops only:
 * experts never see a tier, a score or a review note. See
 * docs/quality-rubric.md.
 */

/** Best first. `provisional` means "too little work to judge yet", not a verdict. */
export const QUALITY_TIERS = [
  'restaff_priority',
  'eligible',
  'needs_review',
  'do_not_restaff',
  'provisional',
] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];

export const QUALITY_REASON_CODES = [
  'LOW_GOLD',
  'LOW_N',
  'LATE_JOIN_ADJ',
  'MISSED_DEADLINE',
  'SLOW_RESPONSE',
  'REVIEWER_DISAGREE',
  'JUDGE_HUMAN_CONFLICT',
  'COMPLIANCE',
  'THIN_INPUT',
] as const;
export type QualityReasonCode = (typeof QUALITY_REASON_CODES)[number];

export const AI_ASSESSORS = ['fake-v1', 'claude'] as const;
export type AiAssessorName = (typeof AI_ASSESSORS)[number];

const reasonList = (column: string) =>
  sql.raw(
    `"${column}" <@ ARRAY[${QUALITY_REASON_CODES.map((code) => `'${code}'`).join(', ')}]::text[]`,
  );

/**
 * One piece of work an expert handed in on an assignment. Insert once; ops
 * adds `reviewer_score` when it reviews the work. `gold_correct` is set only
 * for hidden known-answer ("gold") tasks.
 */
export const assignmentWorkSamples = pgTable(
  'assignment_work_samples',
  {
    id: id(),
    assignmentId: uuid('assignment_id').notNull(),
    /** The client's task reference, e.g. `protocol_017`. */
    taskRef: text('task_ref').notNull(),
    /** When the task was handed to the expert. */
    assignedAt: timestamptz('assigned_at').notNull(),
    dueAt: timestamptz('due_at'),
    /** Null while the task is open or after it was abandoned. */
    submittedAt: timestamptz('submitted_at'),
    abandoned: boolean('abandoned').notNull().default(false),
    /** What the expert wrote. Made-up text in every seed and test. */
    outputText: text('output_text'),
    /** Null when the task isn't a gold task. */
    goldCorrect: boolean('gold_correct'),
    /** Ops's score for this piece of work, 1 to 5. Null until reviewed. */
    reviewerScore: smallint('reviewer_score'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'restrict' }),
    reviewedAt: timestamptz('reviewed_at'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'assignment_work_samples_assignment_fk',
      columns: [t.assignmentId],
      foreignColumns: [projectAssignments.id],
    }).onDelete('restrict'),
    unique('assignment_work_samples_task_unique').on(t.assignmentId, t.taskRef),
    check('assignment_work_samples_task_ref_check', identifierName('task_ref')),
    check(
      'assignment_work_samples_reviewer_score_check',
      sql`reviewer_score IS NULL OR reviewer_score BETWEEN 1 AND 5`,
    ),
    check(
      'assignment_work_samples_reviewed_check',
      sql`(reviewer_score IS NULL) = (reviewed_at IS NULL) AND (reviewed_by IS NULL OR reviewed_at IS NOT NULL)`,
    ),
    check(
      'assignment_work_samples_submitted_check',
      sql`NOT (abandoned AND submitted_at IS NOT NULL) AND (submitted_at IS NULL OR submitted_at >= assigned_at) AND (due_at IS NULL OR due_at > assigned_at)`,
    ),
    check(
      'assignment_work_samples_output_check',
      sql`output_text IS NULL OR length(output_text) <= 20000`,
    ),
    index('assignment_work_samples_assignment_idx').on(t.assignmentId, t.assignedAt),
    index('assignment_work_samples_reviewed_by_idx')
      .on(t.reviewedBy)
      .where(sql`reviewed_by IS NOT NULL`),
  ],
);

export type AssignmentWorkSample = typeof assignmentWorkSamples.$inferSelect;
export type NewAssignmentWorkSample = typeof assignmentWorkSamples.$inferInsert;

/**
 * The latest quality review of one assignment. The scoring columns are
 * recomputed from the samples; the ops columns (`compliance_breach`,
 * `human_override_tier` and its reason) are what a person decided.
 */
export const assignmentQualityReviews = pgTable(
  'assignment_quality_reviews',
  {
    assignmentId: uuid('assignment_id').primaryKey(),
    /** `{ n, goldItems, reviewedTasks, activeDays, joinedLate, … raw rates }`. */
    metrics: jsonb('metrics').notNull(),
    /** Per dimension: `{ observed, shrunk, low, high, n, weight }`, all 0 to 100. */
    dimensionScores: jsonb('dimension_scores').notNull(),
    composite: numeric('composite', { precision: 5, scale: 2, mode: 'number' }).notNull(),
    bandLow: numeric('band_low', { precision: 5, scale: 2, mode: 'number' }).notNull(),
    bandHigh: numeric('band_high', { precision: 5, scale: 2, mode: 'number' }).notNull(),
    /** What the rules decided. The tier in force is `human_override_tier` when set. */
    tier: text('tier', { enum: QUALITY_TIERS }).notNull(),
    reasonCodes: text('reason_codes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The scoring rules' version, e.g. `quality-v1`. */
    rubricVersion: text('rubric_version').notNull(),
    computedAt: timestamptz('computed_at').notNull().defaultNow(),
    /** Set by ops. A breach always means `do_not_restaff`. */
    complianceBreach: boolean('compliance_breach').notNull().default(false),
    humanOverrideTier: text('human_override_tier', { enum: QUALITY_TIERS }),
    /** Ops-only note. Never shown to the expert. */
    overrideReason: text('override_reason'),
    overrideBy: uuid('override_by').references(() => users.id, { onDelete: 'restrict' }),
    overrideAt: timestamptz('override_at'),
  },
  (t) => [
    foreignKey({
      name: 'assignment_quality_reviews_assignment_fk',
      columns: [t.assignmentId],
      foreignColumns: [projectAssignments.id],
    }).onDelete('restrict'),
    check('assignment_quality_reviews_tier_check', inList('tier', QUALITY_TIERS)),
    check(
      'assignment_quality_reviews_override_tier_check',
      sql`human_override_tier IS NULL OR ${inList('human_override_tier', QUALITY_TIERS)}`,
    ),
    check('assignment_quality_reviews_reasons_check', reasonList('reason_codes')),
    check(
      'assignment_quality_reviews_scores_check',
      sql`composite BETWEEN 0 AND 100 AND band_low BETWEEN 0 AND 100 AND band_high BETWEEN 0 AND 100 AND band_low <= composite AND composite <= band_high`,
    ),
    check(
      'assignment_quality_reviews_override_check',
      sql`(human_override_tier IS NULL) = (override_by IS NULL) AND (override_by IS NULL) = (override_at IS NULL) AND (human_override_tier IS NULL OR override_reason IS NOT NULL)`,
    ),
    check(
      'assignment_quality_reviews_override_reason_check',
      sql`override_reason IS NULL OR (length(btrim(override_reason)) >= 10 AND length(override_reason) <= 1000)`,
    ),
    check(
      'assignment_quality_reviews_compliance_check',
      sql`NOT compliance_breach OR (tier = 'do_not_restaff' AND (human_override_tier IS NULL OR human_override_tier = 'do_not_restaff'))`,
    ),
    check('assignment_quality_reviews_metrics_check', jsonObject('metrics')),
    check('assignment_quality_reviews_dimensions_check', jsonObject('dimension_scores')),
    check('assignment_quality_reviews_rubric_check', sql`rubric_version ~ '^quality-v[0-9]+$'`),
    index('assignment_quality_reviews_tier_idx').on(t.tier),
    index('assignment_quality_reviews_override_by_idx')
      .on(t.overrideBy)
      .where(sql`override_by IS NOT NULL`),
  ],
);

export type AssignmentQualityReview = typeof assignmentQualityReviews.$inferSelect;

/**
 * The AI assessor's grade for one work sample. Insert once: a re-run adds a
 * row, and readers take the newest for the sample.
 */
export const aiAssessments = pgTable(
  'ai_assessments',
  {
    id: id(),
    workSampleId: uuid('work_sample_id')
      .notNull()
      .references(() => assignmentWorkSamples.id, { onDelete: 'cascade' }),
    assessor: text('assessor', { enum: AI_ASSESSORS }).notNull(),
    rubricVersion: text('rubric_version').notNull(),
    /** `{ accuracy, depth, clarity, instruction_following }`, each 1 to 5. */
    criterionScores: jsonb('criterion_scores').notNull(),
    pass: boolean('pass').notNull(),
    rationale: text('rationale').notNull(),
    /** Short quotes from the work that back the scores. */
    evidenceQuotes: jsonb('evidence_quotes')
      .notNull()
      .default(sql`'[]'::jsonb`),
    confidence: numeric('confidence', { precision: 3, scale: 2, mode: 'number' }).notNull(),
    /** e.g. `thin_input`, `hedging`, `off_task`. */
    flags: text('flags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (t) => [
    check('ai_assessments_assessor_check', inList('assessor', AI_ASSESSORS)),
    check('ai_assessments_rubric_check', sql`rubric_version ~ '^rubric-v[0-9]+$'`),
    check('ai_assessments_scores_check', jsonObject('criterion_scores')),
    check('ai_assessments_quotes_check', sql`jsonb_typeof(evidence_quotes) = 'array'`),
    check('ai_assessments_confidence_check', sql`confidence BETWEEN 0 AND 1`),
    check('ai_assessments_rationale_check', sql`length(rationale) BETWEEN 1 AND 4000`),
    check(
      'ai_assessments_flags_check',
      sql`flags <@ ARRAY['thin_input', 'hedging', 'off_task', 'no_reference']::text[]`,
    ),
    index('ai_assessments_sample_idx').on(t.workSampleId, t.createdAt.desc().nullsFirst()),
  ],
);

export type AiAssessment = typeof aiAssessments.$inferSelect;
