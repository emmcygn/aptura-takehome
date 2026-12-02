import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  APPLICATION_DECISIONS,
  APPLICATION_STATUSES,
  APPLICATION_STEP_STATES,
  PROJECT_CONSENT_STATUSES,
  PROJECT_INVITATION_STATUSES,
  PROVIDER_OPERATION_KINDS,
  PROVIDER_OPERATION_STATES,
  RATE_UNITS,
} from '../enums.js';
import { applications, applicationSteps } from './applications.js';
import { assessmentAttempts } from './assessment-attempts.js';
import { assessments } from './assessments.js';
import {
  createdAt,
  currencyCode,
  id,
  inList,
  score,
  scoreRange,
  timestamptz,
  updatedAt,
} from './columns.js';
import { expertProfiles } from './experts.js';
import { identityVerifications, contracts, offers } from './onboarding.js';
import { users } from './identity.js';
import { jobs } from './jobs.js';
import { projects } from './projects.js';
import { projectAssignments } from './staffing.js';

/*
 * Pipeline tables: what an expert was shown and agreed to, work with outside
 * providers, and what staffing saves. A missing `job_listing_details` or
 * `project_staffing_state` row means every revision in it is 1.
 */

/** A complete pay amount. The three columns are only ever written together. */
const payColumns = () => ({
  rateMinor: integer('rate_minor').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  rateUnit: text('rate_unit', { enum: RATE_UNITS }).notNull(),
  hoursPerWeek: smallint('hours_per_week'),
  startsOn: date('starts_on', { mode: 'string' }),
});

const payChecks = (table: string) => [
  check(`${table}_rate_minor_check`, sql`rate_minor >= 0`),
  check(`${table}_currency_check`, currencyCode('currency')),
  check(`${table}_rate_unit_check`, inList('rate_unit', RATE_UNITS)),
  check(
    `${table}_hours_per_week_check`,
    sql`hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168`,
  ),
];

/** `column` is null, or 10 to 1,000 characters without counting outer spaces. */
const privateReason = (column: string) =>
  sql.raw(
    `"${column}" IS NULL OR (length(btrim("${column}")) >= 10 AND length("${column}") <= 1000)`,
  );

export const jobListingDetails = pgTable(
  'job_listing_details',
  {
    jobId: uuid('job_id')
      .primaryKey()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    requirements: text('requirements')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Goes up by one with each saved change. An expert submits the one they saw. */
    revision: integer('revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [check('job_listing_details_revision_check', sql`revision >= 1`)],
);

export type JobListingDetails = typeof jobListingDetails.$inferSelect;

/** Why ops waived an ordinary assessment. Private to ops. */
export const stepWaivers = pgTable(
  'step_waivers',
  {
    applicationStepId: uuid('application_step_id').primaryKey(),
    /** Null only after erasure. */
    reason: text('reason'),
    waivedBy: uuid('waived_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    waivedAt: timestamptz('waived_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'step_waivers_application_step_fk',
      columns: [t.applicationStepId],
      foreignColumns: [applicationSteps.id],
    }).onDelete('restrict'),
    check('step_waivers_reason_check', privateReason('reason')),
    index('step_waivers_waived_by_idx').on(t.waivedBy),
  ],
);

/**
 * A result that changed after ops decided. The row and its revision survive
 * closing and reopening, so an old tab cannot acknowledge a newer change.
 */
export const resultChangeNotices = pgTable(
  'result_change_notices',
  {
    applicationStepId: uuid('application_step_id').primaryKey(),
    attemptId: uuid('attempt_id'),
    revision: integer('revision').notNull().default(1),
    state: text('state', { enum: APPLICATION_STEP_STATES }).notNull(),
    score: score('score'),
    changedAt: timestamptz('changed_at').notNull().defaultNow(),
    /** Set when the result went back to what ops decided on. */
    closedAt: timestamptz('closed_at'),
    acknowledgedAt: timestamptz('acknowledged_at'),
    acknowledgedBy: uuid('acknowledged_by').references(() => users.id, { onDelete: 'restrict' }),
  },
  (t) => [
    foreignKey({
      name: 'result_change_notices_application_step_fk',
      columns: [t.applicationStepId],
      foreignColumns: [applicationSteps.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'result_change_notices_attempt_fk',
      columns: [t.attemptId],
      foreignColumns: [assessmentAttempts.id],
    }).onDelete('restrict'),
    check('result_change_notices_revision_check', sql`revision >= 1`),
    check('result_change_notices_state_check', inList('state', APPLICATION_STEP_STATES)),
    check('result_change_notices_score_check', scoreRange('score')),
    check(
      'result_change_notices_acknowledged_check',
      sql`(acknowledged_at IS NULL) = (acknowledged_by IS NULL)`,
    ),
    index('result_change_notices_attempt_idx')
      .on(t.attemptId)
      .where(sql`attempt_id IS NOT NULL`),
    index('result_change_notices_acknowledged_by_idx')
      .on(t.acknowledgedBy)
      .where(sql`acknowledged_by IS NOT NULL`),
    index('result_change_notices_open_idx')
      .on(t.changedAt, t.applicationStepId)
      .where(sql`closed_at IS NULL AND acknowledged_at IS NULL`),
  ],
);

export type ResultChangeNotice = typeof resultChangeNotices.$inferSelect;

/** Counters that make older agreements or confirmations stale. Change them under the project lock. */
export const projectStaffingState = pgTable(
  'project_staffing_state',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'restrict' }),
    /** Goes up when the project is paused, so reopening it does not revive old consent. */
    consentGeneration: integer('consent_generation').notNull().default(1),
    /** Goes up when the required tests change. */
    requirementsRevision: integer('requirements_revision').notNull().default(1),
    /** Goes up when the headcount target or the active roster changes. */
    capacityRevision: integer('capacity_revision').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  () => [
    check(
      'project_staffing_state_counters_check',
      sql`consent_generation >= 1 AND requirements_revision >= 1 AND capacity_revision >= 1`,
    ),
  ],
);

/** A test everyone must pass before they can join the project. */
export const projectTestRequirements = pgTable(
  'project_test_requirements',
  {
    id: id(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'restrict' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('project_test_requirements_unique').on(t.projectId, t.assessmentId),
    index('project_test_requirements_assessment_idx').on(t.assessmentId),
    index('project_test_requirements_created_by_idx').on(t.createdBy),
  ],
);

/** Terms offered to an expert who did not apply through the project's own job. Fixed once sent. */
export const projectInvitations = pgTable(
  'project_invitations',
  {
    id: id(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    expertId: uuid('expert_id').notNull(),
    status: text('status', { enum: PROJECT_INVITATION_STATUSES }).notNull().default('pending'),
    ...payColumns(),
    /** Null when blank, or after erasure. */
    message: text('message'),
    expiresAt: timestamptz('expires_at').notNull(),
    respondedAt: timestamptz('responded_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'project_invitations_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    // Target of the composite foreign keys below.
    unique('project_invitations_owner_unique').on(t.id, t.expertId, t.projectId),
    check('project_invitations_status_check', inList('status', PROJECT_INVITATION_STATUSES)),
    ...payChecks('project_invitations'),
    check(
      'project_invitations_message_check',
      sql`message IS NULL OR length(message) BETWEEN 1 AND 2000`,
    ),
    check('project_invitations_expires_at_check', sql`expires_at > created_at`),
    check(
      'project_invitations_responded_at_check',
      sql`(status IN ('accepted', 'declined')) = (responded_at IS NOT NULL)`,
    ),
    uniqueIndex('project_invitations_one_pending_idx')
      .on(t.projectId, t.expertId)
      .where(sql`status = 'pending'`),
    index('project_invitations_expert_idx').on(t.expertId, t.createdAt.desc().nullsFirst()),
    // A project's invitations, newest first.
    index('project_invitations_project_created_idx').on(
      t.projectId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('project_invitations_created_by_idx').on(t.createdBy),
    index('project_invitations_due_idx')
      .on(t.expiresAt, t.id)
      .where(sql`status = 'pending'`),
  ],
);

export type ProjectInvitation = typeof projectInvitations.$inferSelect;

/**
 * An expert's agreement to one project's exact terms. Agreeing again adds a
 * row, and older rows keep their history. The terms are copied from the offer or
 * invitation.
 */
export const projectConsents = pgTable(
  'project_consents',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    offerId: uuid('offer_id'),
    invitationId: uuid('invitation_id'),
    ...payColumns(),
    /** The project's counters when the expert agreed. A newer value makes this stale. */
    consentGeneration: integer('consent_generation').notNull(),
    requirementsRevision: integer('requirements_revision').notNull(),
    status: text('status', { enum: PROJECT_CONSENT_STATUSES }).notNull().default('active'),
    acceptedAt: timestamptz('accepted_at').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    endedAt: timestamptz('ended_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'project_consents_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'project_consents_offer_fk',
      columns: [t.offerId],
      foreignColumns: [offers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'project_consents_invitation_fk',
      columns: [t.invitationId, t.expertId, t.projectId],
      foreignColumns: [
        projectInvitations.id,
        projectInvitations.expertId,
        projectInvitations.projectId,
      ],
    }).onDelete('restrict'),
    // Target of the composite foreign keys below, and of Strand 3's attempt link.
    unique('project_consents_owner_unique').on(t.id, t.expertId, t.projectId),
    check('project_consents_source_check', sql`num_nonnulls(offer_id, invitation_id) = 1`),
    check('project_consents_status_check', inList('status', PROJECT_CONSENT_STATUSES)),
    ...payChecks('project_consents'),
    check(
      'project_consents_counters_check',
      sql`consent_generation >= 1 AND requirements_revision >= 1`,
    ),
    check('project_consents_expires_at_check', sql`expires_at > accepted_at`),
    check('project_consents_ended_at_check', sql`(status = 'active') = (ended_at IS NULL)`),
    uniqueIndex('project_consents_one_active_idx')
      .on(t.projectId, t.expertId)
      .where(sql`status = 'active'`),
    index('project_consents_expert_idx').on(t.expertId, t.acceptedAt.desc().nullsFirst()),
    index('project_consents_offer_idx')
      .on(t.offerId)
      .where(sql`offer_id IS NOT NULL`),
    index('project_consents_invitation_idx')
      .on(t.invitationId, t.expertId, t.projectId)
      .where(sql`invitation_id IS NOT NULL`),
    index('project_consents_due_idx')
      .on(t.expiresAt, t.id)
      .where(sql`status = 'active'`),
  ],
);

export type ProjectConsent = typeof projectConsents.$inferSelect;

/**
 * The exact text an expert agreed to each time. The database only allows
 * `terms_text` to be cleared, and nothing else to change. See `termsText` for
 * who may clear it. A null consent means either an offer with no project or
 * text for an older project offer accepted before consent was saved.
 */
export const agreementAddenda = pgTable(
  'agreement_addenda',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    offerId: uuid('offer_id'),
    invitationId: uuid('invitation_id'),
    consentId: uuid('consent_id'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'restrict' }),
    requirementsRevision: integer('requirements_revision'),
    consentGeneration: integer('consent_generation'),
    /** The required tests the expert was shown, in order. */
    testAssessmentIds: uuid('test_assessment_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /**
     * Required on insert, then only ever cleared. Erasure must clear it, but the
     * database does not stop the app from clearing it earlier. No app code may.
     */
    termsText: text('terms_text'),
    acceptedAt: timestamptz('accepted_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'agreement_addenda_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agreement_addenda_offer_fk',
      columns: [t.offerId],
      foreignColumns: [offers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agreement_addenda_invitation_fk',
      columns: [t.invitationId, t.expertId, t.projectId],
      foreignColumns: [
        projectInvitations.id,
        projectInvitations.expertId,
        projectInvitations.projectId,
      ],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agreement_addenda_consent_fk',
      columns: [t.consentId, t.expertId, t.projectId],
      foreignColumns: [projectConsents.id, projectConsents.expertId, projectConsents.projectId],
    }).onDelete('restrict'),
    unique('agreement_addenda_consent_unique').on(t.consentId),
    check('agreement_addenda_source_check', sql`num_nonnulls(offer_id, invitation_id) = 1`),
    // A composite foreign key is not checked while one of its columns is null.
    check(
      'agreement_addenda_project_check',
      sql`num_nonnulls(project_id, consent_id, requirements_revision, consent_generation) IN (0, 4)
        AND (invitation_id IS NULL OR project_id IS NOT NULL)`,
    ),
    check(
      'agreement_addenda_terms_text_check',
      sql`terms_text IS NULL OR length(terms_text) BETWEEN 1 AND 20000`,
    ),
    index('agreement_addenda_expert_idx').on(t.expertId, t.acceptedAt.desc().nullsFirst()),
    index('agreement_addenda_offer_idx')
      .on(t.offerId)
      .where(sql`offer_id IS NOT NULL`),
    index('agreement_addenda_invitation_idx')
      .on(t.invitationId, t.expertId, t.projectId)
      .where(sql`invitation_id IS NOT NULL`),
    index('agreement_addenda_consent_idx')
      .on(t.consentId, t.expertId, t.projectId)
      .where(sql`consent_id IS NOT NULL`),
    index('agreement_addenda_project_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
  ],
);

export type AgreementAddendum = typeof agreementAddenda.$inferSelect;

/** Links an accepted offer to the one that replaced it. */
export const offerSupersessions = pgTable(
  'offer_supersessions',
  {
    oldOfferId: uuid('old_offer_id').primaryKey(),
    newOfferId: uuid('new_offer_id').notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'offer_supersessions_old_offer_fk',
      columns: [t.oldOfferId],
      foreignColumns: [offers.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'offer_supersessions_new_offer_fk',
      columns: [t.newOfferId],
      foreignColumns: [offers.id],
    }).onDelete('restrict'),
    unique('offer_supersessions_new_offer_unique').on(t.newOfferId),
    check('offer_supersessions_different_check', sql`old_offer_id <> new_offer_id`),
    index('offer_supersessions_created_by_idx').on(t.createdBy),
  ],
);

/**
 * One piece of work with an identity or e-sign provider. The id is the
 * provider's idempotency key, and is saved before the provider is called, so
 * the work can be found and cleaned up even if the reply is lost.
 */
export const providerOperations = pgTable(
  'provider_operations',
  {
    id: id(),
    expertId: uuid('expert_id').notNull(),
    kind: text('kind', { enum: PROVIDER_OPERATION_KINDS }).notNull(),
    contractId: uuid('contract_id'),
    identityVerificationId: uuid('identity_verification_id'),
    state: text('state', { enum: PROVIDER_OPERATION_STATES }).notNull().default('creating'),
    provider: text('provider').notNull(),
    /** Opens the provider's page, so it is only kept while the work is live. */
    url: text('url'),
    /** When the expert came back and the provider had not decided yet. */
    handedInAt: timestamptz('handed_in_at'),
    endedAt: timestamptz('ended_at'),
    reopenedAt: timestamptz('reopened_at'),
    reopenedBy: uuid('reopened_by').references(() => users.id, { onDelete: 'restrict' }),
    /** Private to ops. Null after erasure. */
    reopenReason: text('reopen_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'provider_operations_expert_fk',
      columns: [t.expertId],
      foreignColumns: [expertProfiles.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'provider_operations_contract_fk',
      columns: [t.contractId],
      foreignColumns: [contracts.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'provider_operations_identity_fk',
      columns: [t.identityVerificationId],
      foreignColumns: [identityVerifications.id],
    }).onDelete('restrict'),
    unique('provider_operations_contract_unique').on(t.contractId),
    unique('provider_operations_identity_unique').on(t.identityVerificationId),
    check('provider_operations_kind_check', inList('kind', PROVIDER_OPERATION_KINDS)),
    check('provider_operations_state_check', inList('state', PROVIDER_OPERATION_STATES)),
    check(
      'provider_operations_target_check',
      sql`(kind = 'contract') = (contract_id IS NOT NULL)
        AND (kind = 'identity' OR identity_verification_id IS NULL)`,
    ),
    // `creating` has no link yet. A finished operation must not keep one.
    check('provider_operations_url_check', sql`(state IN ('open', 'waiting')) = (url IS NOT NULL)`),
    check(
      'provider_operations_identity_state_check',
      sql`kind = 'contract' OR state IN ('creating', 'cancelled') OR identity_verification_id IS NOT NULL`,
    ),
    check(
      'provider_operations_ended_at_check',
      sql`(state IN ('creating', 'open', 'waiting')) = (ended_at IS NULL)`,
    ),
    check('provider_operations_waiting_check', sql`state <> 'waiting' OR handed_in_at IS NOT NULL`),
    check(
      'provider_operations_reopened_check',
      sql`(reopened_at IS NULL) = (reopened_by IS NULL)
        AND (reopened_at IS NULL OR state = 'rejected')
        AND (reopened_at IS NOT NULL OR reopen_reason IS NULL)`,
    ),
    check('provider_operations_reopen_reason_check', privateReason('reopen_reason')),
    uniqueIndex('provider_operations_one_live_idx')
      .on(t.expertId, t.kind)
      .where(sql`state IN ('creating', 'open', 'waiting')`),
    index('provider_operations_expert_idx').on(t.expertId, t.kind, t.createdAt.desc().nullsFirst()),
    index('provider_operations_reopened_by_idx')
      .on(t.reopenedBy)
      .where(sql`reopened_by IS NOT NULL`),
    index('provider_operations_live_idx')
      .on(t.id)
      .where(sql`state IN ('creating', 'open', 'waiting')`),
  ],
);

export type ProviderOperation = typeof providerOperations.$inferSelect;

/** The terms an assignment was made under. Older assignments have no row: their hours are unknown. */
export const projectAssignmentTerms = pgTable(
  'project_assignment_terms',
  {
    assignmentId: uuid('assignment_id').primaryKey(),
    consentId: uuid('consent_id').notNull(),
    ...payColumns(),
    /**
     * Why ops went over the target. Private to ops. Erasure must clear it, but the
     * database does not stop the app from clearing it earlier. No app code may.
     */
    overTargetReason: text('over_target_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'project_assignment_terms_assignment_fk',
      columns: [t.assignmentId],
      foreignColumns: [projectAssignments.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'project_assignment_terms_consent_fk',
      columns: [t.consentId],
      foreignColumns: [projectConsents.id],
    }).onDelete('restrict'),
    unique('project_assignment_terms_consent_unique').on(t.consentId),
    ...payChecks('project_assignment_terms'),
    check('project_assignment_terms_reason_check', privateReason('over_target_reason')),
  ],
);

export type ProjectAssignmentTerms = typeof projectAssignmentTerms.$inferSelect;

/**
 * Proof that ops was shown a full project before going over its target. It can
 * be used once, by the same person, for exactly what they were shown.
 */
export const headcountChallenges = pgTable(
  'headcount_challenges',
  {
    id: id(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    projectId: uuid('project_id').notNull(),
    expertId: uuid('expert_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    consentId: uuid('consent_id').notNull(),
    seenActive: integer('seen_active').notNull(),
    seenTarget: integer('seen_target').notNull(),
    capacityRevision: integer('capacity_revision').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    usedAt: timestamptz('used_at'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'headcount_challenges_application_fk',
      columns: [t.applicationId, t.expertId],
      foreignColumns: [applications.id, applications.expertId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'headcount_challenges_consent_fk',
      columns: [t.consentId, t.expertId, t.projectId],
      foreignColumns: [projectConsents.id, projectConsents.expertId, projectConsents.projectId],
    }).onDelete('restrict'),
    check(
      'headcount_challenges_seen_check',
      sql`seen_target > 0 AND seen_active >= seen_target AND capacity_revision >= 1`,
    ),
    check('headcount_challenges_expires_at_check', sql`expires_at > created_at`),
    index('headcount_challenges_actor_idx').on(t.actorId),
    index('headcount_challenges_application_idx').on(t.applicationId, t.expertId),
    index('headcount_challenges_consent_idx').on(t.consentId, t.expertId, t.projectId),
  ],
);

export type HeadcountChallenge = typeof headcountChallenges.$inferSelect;

/**
 * One saved ops decision, so that repeating the same request returns its
 * result. An ID only means something for the ops user who sent it. Reasons are
 * not kept here: a repeat is compared with the application or its waivers.
 */
export const applicationDecisionRequests = pgTable(
  'application_decision_requests',
  {
    actorId: uuid('actor_id').notNull(),
    requestId: uuid('request_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    decision: text('decision', { enum: APPLICATION_DECISIONS }).notNull(),
    expectedStatus: text('expected_status', { enum: APPLICATION_STATUSES }).notNull(),
    /**
     * A hash of what ops was shown. IDs and scores can be guessed from it, so it
     * is null after erasure. Required on insert, and never changed otherwise.
     */
    reviewVersion: text('review_version'),
    waiverUsed: boolean('waiver_used').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({
      name: 'application_decision_requests_pk',
      columns: [t.actorId, t.requestId],
    }),
    foreignKey({
      name: 'application_decision_requests_actor_fk',
      columns: [t.actorId],
      foreignColumns: [users.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'application_decision_requests_application_fk',
      columns: [t.applicationId],
      foreignColumns: [applications.id],
    }).onDelete('restrict'),
    check(
      'application_decision_requests_decision_check',
      inList('decision', APPLICATION_DECISIONS),
    ),
    check(
      'application_decision_requests_expected_status_check',
      sql`(decision = 'pass' AND expected_status IN ('submitted', 'in_assessment'))
        OR (decision = 'decline' AND expected_status
          IN ('submitted', 'in_assessment', 'passed', 'offered', 'onboarding'))`,
    ),
    check(
      'application_decision_requests_review_version_check',
      sql`review_version IS NULL OR review_version ~ '^v[1-9][0-9]{0,3}:[0-9a-f]{64}$'`,
    ),
    check('application_decision_requests_waiver_check', sql`decision = 'pass' OR NOT waiver_used`),
    index('application_decision_requests_application_idx').on(t.applicationId),
  ],
);

export type ApplicationDecisionRequest = typeof applicationDecisionRequests.$inferSelect;

/** Where each sweep carries on from. Null means start from the beginning. */
export const pipelineSweepCursors = pgTable(
  'pipeline_sweep_cursors',
  {
    name: text('name').primaryKey(),
    lastId: uuid('last_id'),
    updatedAt: updatedAt(),
  },
  () => [check('pipeline_sweep_cursors_name_check', sql`name ~ '^[a-z][a-z0-9_]{2,63}$'`)],
);
