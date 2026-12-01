import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { assessmentAttempts } from './assessment-attempts.js';
import { assessments } from './assessments.js';
import { createdAt, id, inList, score, scoreRange, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';

const attemptId = () =>
  uuid('attempt_id')
    .notNull()
    .references(() => assessmentAttempts.id, { onDelete: 'restrict' });
/** Repeated from the attempt (a trigger keeps them equal) so erasure can fence every writer. */
const expertId = () =>
  uuid('expert_id')
    .notNull()
    .references(() => expertProfiles.userId, { onDelete: 'restrict' });
const hash = (column: string): SQL =>
  sql.raw(`"${column}" IS NULL OR "${column}" ~ '^[0-9a-f]{64}$'`);

export const ASSESSMENT_DECISION_SOURCES = ['answer_key', 'review', 'correction'] as const;
export const ASSESSMENT_ATTEMPT_ACTIONS = ['ended', 'voided', 'marking_retried'] as const;
export const ASSESSMENT_ADJUSTMENT_STATUSES = [
  'requested',
  'approved',
  'declined',
  'replaced',
  'withdrawn',
] as const;

/** Delivery facts that the shared attempt row does not hold. One row per delivered attempt. */
export const assessmentAttemptDelivery = pgTable(
  'assessment_attempt_delivery',
  {
    attemptId: uuid('attempt_id').primaryKey(),
    expertId: uuid('expert_id').notNull(),
    /** The pinned version's limit at Start. Extra time is always worked out from it. */
    originalTimeLimitSeconds: integer('original_time_limit_seconds'),
    /** Hash of the last save's input, so a lost reply can be replayed. Cleared on erasure. */
    lastSaveHash: text('last_save_hash'),
    /** An ops retry starts a new generation, which fences jobs queued by the old one. */
    markGeneration: integer('mark_generation').notNull().default(0),
    /** Failed marking tries in this generation. A redelivered job never resets it. */
    markTries: smallint('mark_tries').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Named by hand: the generated names are longer than Postgres allows.
    foreignKey({
      name: 'assessment_attempt_delivery_attempt_fk',
      columns: [t.attemptId],
      foreignColumns: [assessmentAttempts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'assessment_attempt_delivery_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    check('assessment_attempt_delivery_save_hash_check', hash('last_save_hash')),
    check(
      'assessment_attempt_delivery_marking_check',
      sql`mark_generation >= 0 AND mark_tries BETWEEN 0 AND 3`,
    ),
    check(
      'assessment_attempt_delivery_limit_check',
      sql`original_time_limit_seconds IS NULL OR original_time_limit_seconds > 0`,
    ),
    index('assessment_attempt_delivery_expert_idx').on(t.expertId),
  ],
);

/** Every successful Start request, including ones that returned an attempt already open. */
export const assessmentStartReceipts = pgTable(
  'assessment_start_receipts',
  {
    id: id(),
    expertId: expertId(),
    requestId: uuid('request_id').notNull(),
    /** Hash of the target. Cleared on erasure. */
    inputHash: text('input_hash'),
    attemptId: attemptId(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('assessment_start_receipts_request_unique').on(t.expertId, t.requestId),
    check('assessment_start_receipts_hash_check', hash('input_hash')),
    index('assessment_start_receipts_attempt_idx').on(t.attemptId),
  ],
);

/** Every decision on an attempt, oldest first. Rows are only added; erasure clears free text. */
export const assessmentDecisions = pgTable(
  'assessment_decisions',
  {
    id: id(),
    attemptId: attemptId(),
    expertId: expertId(),
    revision: integer('revision').notNull(),
    source: text('source', { enum: ASSESSMENT_DECISION_SOURCES }).notNull(),
    /** Null only for an older result that never had one, saved before its first correction. */
    score: score('score'),
    passed: boolean('passed').notNull(),
    marks: jsonb('marks'),
    /** Shown to the expert. */
    feedback: text('feedback'),
    /** Ops only. */
    internalNote: text('internal_note'),
    /** Ops only. */
    reason: text('reason'),
    requestId: uuid('request_id'),
    inputHash: text('input_hash'),
    /** Null when the answer key decided. */
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('assessment_decisions_revision_unique').on(t.attemptId, t.revision),
    uniqueIndex('assessment_decisions_request_idx')
      .on(t.decidedBy, t.requestId)
      .where(sql`request_id IS NOT NULL`),
    check('assessment_decisions_revision_check', sql`revision >= 1`),
    check('assessment_decisions_source_check', inList('source', ASSESSMENT_DECISION_SOURCES)),
    check('assessment_decisions_score_check', scoreRange('score')),
    check(
      'assessment_decisions_score_known_check',
      sql`score IS NOT NULL OR (source = 'answer_key' AND revision = 1)`,
    ),
    check('assessment_decisions_hash_check', hash('input_hash')),
    check(
      'assessment_decisions_actor_check',
      sql`(source = 'answer_key') = (decided_by IS NULL) AND (decided_by IS NULL) = (request_id IS NULL)`,
    ),
    index('assessment_decisions_expert_idx').on(t.expertId),
    index('assessment_decisions_decided_by_idx')
      .on(t.decidedBy)
      .where(sql`decided_by IS NOT NULL`),
  ],
);

/** What ops did to an attempt besides deciding it. Rows are only added. */
export const assessmentAttemptActions = pgTable(
  'assessment_attempt_actions',
  {
    id: id(),
    attemptId: uuid('attempt_id').notNull(),
    expertId: uuid('expert_id').notNull(),
    action: text('action', { enum: ASSESSMENT_ATTEMPT_ACTIONS }).notNull(),
    /** Ops only. Cleared on erasure. */
    reason: text('reason'),
    requestId: uuid('request_id').notNull(),
    inputHash: text('input_hash'),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'assessment_attempt_actions_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'assessment_attempt_actions_attempt_fk',
      columns: [t.attemptId],
      foreignColumns: [assessmentAttempts.id],
    }).onDelete('restrict'),
    unique('assessment_attempt_actions_request_unique').on(t.actorId, t.requestId),
    check('assessment_attempt_actions_action_check', inList('action', ASSESSMENT_ATTEMPT_ACTIONS)),
    check('assessment_attempt_actions_hash_check', hash('input_hash')),
    index('assessment_attempt_actions_attempt_idx').on(t.attemptId, t.createdAt),
    index('assessment_attempt_actions_expert_idx').on(t.expertId),
  ],
);

/**
 * Where attempt recovery got to, so a restart carries on instead of retrying the same bad rows.
 * There is no foreign key: moving the position must not lock someone else's attempt.
 */
export const assessmentRecoveryProgress = pgTable(
  'assessment_recovery_progress',
  {
    name: text('name').primaryKey(),
    /** Null means start from the first attempt. */
    lastAttemptId: uuid('last_attempt_id'),
    updatedAt: updatedAt(),
  },
  () => [
    check('assessment_recovery_progress_name_check', sql`name = 'assessments.recover_attempts'`),
  ],
);

/** Extra-time requests and decisions. There is no reason column: we never ask why. */
export const assessmentAdjustments = pgTable(
  'assessment_adjustments',
  {
    id: id(),
    expertId: expertId(),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'restrict' }),
    status: text('status', { enum: ASSESSMENT_ADJUSTMENT_STATUSES }).notNull(),
    percent: smallint('percent'),
    requestId: uuid('request_id').notNull(),
    decisionRequestId: uuid('decision_request_id'),
    decisionHash: text('decision_hash'),
    /** Whether the approval extended a sitting that was open at the time. */
    appliedToOpen: boolean('applied_to_open').notNull().default(false),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    decidedAt: timestamptz('decided_at'),
    /** Kept apart from the approval, so a lost reply to either one can still be replayed. */
    withdrawnBy: uuid('withdrawn_by'),
    withdrawnAt: timestamptz('withdrawn_at'),
    withdrawalRequestId: uuid('withdrawal_request_id'),
    withdrawalHash: text('withdrawal_hash'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('assessment_adjustments_request_unique').on(t.expertId, t.requestId),
    uniqueIndex('assessment_adjustments_one_request_idx')
      .on(t.expertId, t.assessmentId)
      .where(sql`status = 'requested'`),
    uniqueIndex('assessment_adjustments_one_approval_idx')
      .on(t.expertId, t.assessmentId)
      .where(sql`status = 'approved'`),
    check('assessment_adjustments_status_check', inList('status', ASSESSMENT_ADJUSTMENT_STATUSES)),
    check(
      'assessment_adjustments_percent_check',
      sql`CASE WHEN status IN ('requested', 'declined') THEN percent IS NULL
        WHEN status = 'approved' THEN percent IS NOT NULL AND percent IN (25, 50, 100, 200)
        ELSE percent IS NULL OR percent IN (25, 50, 100, 200) END`,
    ),
    check(
      'assessment_adjustments_decided_check',
      sql`status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)`,
    ),
    check('assessment_adjustments_hash_check', hash('decision_hash')),
    check('assessment_adjustments_withdrawal_hash_check', hash('withdrawal_hash')),
    check(
      'assessment_adjustments_withdrawn_check',
      sql`num_nonnulls(withdrawn_by, withdrawn_at, withdrawal_request_id) = CASE WHEN status = 'withdrawn' THEN 3 ELSE 0 END`,
    ),
    // Named by hand, like the other long ones.
    foreignKey({
      name: 'assessment_adjustments_withdrawn_by_fk',
      columns: [t.withdrawnBy],
      foreignColumns: [users.id],
    }).onDelete('restrict'),
    uniqueIndex('assessment_adjustments_decision_request_idx')
      .on(t.decidedBy, t.decisionRequestId)
      .where(sql`decision_request_id IS NOT NULL`),
    uniqueIndex('assessment_adjustments_withdrawal_request_idx')
      .on(t.withdrawnBy, t.withdrawalRequestId)
      .where(sql`withdrawn_by IS NOT NULL`),
    index('assessment_adjustments_assessment_idx').on(t.assessmentId),
    index('assessment_adjustments_decided_by_idx')
      .on(t.decidedBy)
      .where(sql`decided_by IS NOT NULL`),
    index('assessment_adjustments_queue_idx')
      .on(t.createdAt)
      .where(sql`status = 'requested'`),
  ],
);
