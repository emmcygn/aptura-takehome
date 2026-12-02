import {
  assignmentQualityReviews,
  notifications,
  projects,
  QUALITY_TIERS,
  qualityRubrics,
  qualityRubricScores,
  qualityRubricVersions,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { emailIdFor } from '../../core/email/send-templated-email.js';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

/** Why ops marked a compliance breach (compliance C5). The note itself goes to `notes`. */
export const BREACH_REASONS = [
  'shared_client_material',
  'undisclosed_conflict',
  'mnpi_disclosure',
  'misrepresented_identity_or_credentials',
  'other',
] as const;
export type BreachReason = (typeof BREACH_REASONS)[number];

/**
 * Ops only. None of these carry `expertId`, so they never appear on the
 * history an expert can see: experts never learn their tier.
 */
export const events = withEventChecks(
  defineEvents({
    'quality_review.submitted': {
      subjectType: 'project_assignment',
      payload: {
        reviewedCount: f.number(),
        complianceBreach: f.boolean(),
        tier: f.enum(QUALITY_TIERS),
        /** Set when this review newly marked a breach. Older events have none. */
        breachReason: f.optional(f.enum(BREACH_REASONS)),
      },
    },
    'quality_review.overridden': {
      subjectType: 'project_assignment',
      payload: { tier: f.nullable(f.enum(QUALITY_TIERS)), computedTier: f.enum(QUALITY_TIERS) },
    },
    'expert.restaff_invited': {
      subjectType: 'project',
      payload: { expertId: f.id(), fromAssignmentId: f.id(), tier: f.enum(QUALITY_TIERS) },
    },
    // Rubric editor. Counts and IDs only, never rubric text.
    'quality_rubric.created': {
      subjectType: 'quality_rubric',
      payload: { versionId: f.id() },
    },
    'quality_rubric_version.saved': {
      subjectType: 'quality_rubric_version',
      payload: { errors: f.number(), warnings: f.number() },
    },
    'quality_rubric_version.created': {
      subjectType: 'quality_rubric_version',
      payload: { fromVersionId: f.id(), version: f.number() },
    },
    'quality_rubric_version.scored': {
      subjectType: 'quality_rubric_version',
      payload: { scoreId: f.id(), byClaude: f.boolean(), gated: f.boolean() },
    },
  }),
  {
    'quality_review.submitted': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [review] = await tx
        .select({
          tier: assignmentQualityReviews.tier,
          breach: assignmentQualityReviews.complianceBreach,
        })
        .from(assignmentQualityReviews)
        .where(eq(assignmentQualityReviews.assignmentId, event.subjectId));
      return review?.tier === payload.tier && review.breach === payload.complianceBreach;
    },
    'quality_review.overridden': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [review] = await tx
        .select({
          override: assignmentQualityReviews.humanOverrideTier,
          by: assignmentQualityReviews.overrideBy,
          tier: assignmentQualityReviews.tier,
        })
        .from(assignmentQualityReviews)
        .where(eq(assignmentQualityReviews.assignmentId, event.subjectId));
      if (review === undefined || review.tier !== payload.computedTier) return false;
      return payload.tier === null
        ? review.override === null
        : review.override === payload.tier && review.by === event.actor.id;
    },
    'expert.restaff_invited': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, event.subjectId));
      if (project === undefined) return false;
      // The invite is already queued, in the same transaction, for this expert.
      const [queued] = await tx
        .select({ id: notifications.id })
        .from(notifications)
        .where(
          and(
            eq(notifications.id, emailIdFor(`restaff:${event.subjectId}:${payload.expertId}`)),
            eq(notifications.recipientUserId, payload.expertId),
            eq(notifications.channel, 'email'),
          ),
        );
      return queued !== undefined;
    },
    'quality_rubric.created': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [version] = await tx
        .select({ id: qualityRubricVersions.id })
        .from(qualityRubricVersions)
        .innerJoin(qualityRubrics, eq(qualityRubrics.id, qualityRubricVersions.rubricId))
        .where(
          and(
            eq(qualityRubricVersions.id, payload.versionId),
            eq(qualityRubrics.id, event.subjectId),
            eq(qualityRubrics.createdBy, event.actor.id),
          ),
        );
      return version !== undefined;
    },
    'quality_rubric_version.saved': async (tx, event) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [version] = await tx
        .select({ by: qualityRubricVersions.updatedBy, lockedAt: qualityRubricVersions.lockedAt })
        .from(qualityRubricVersions)
        .where(eq(qualityRubricVersions.id, event.subjectId));
      return version?.by === event.actor.id && version.lockedAt === null;
    },
    'quality_rubric_version.created': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [version] = await tx
        .select({ version: qualityRubricVersions.version })
        .from(qualityRubricVersions)
        .where(eq(qualityRubricVersions.id, event.subjectId));
      return version?.version === payload.version;
    },
    'quality_rubric_version.scored': async (tx, event, payload) => {
      if (event.actor?.role !== 'ops' || event.expertId !== undefined) return false;
      const [score] = await tx
        .select({ assessor: qualityRubricScores.assessor, by: qualityRubricScores.scoredBy })
        .from(qualityRubricScores)
        .where(
          and(
            eq(qualityRubricScores.id, payload.scoreId),
            eq(qualityRubricScores.rubricVersionId, event.subjectId),
          ),
        );
      return (
        score !== undefined &&
        (score.assessor === 'claude') === payload.byClaude &&
        score.by === event.actor.id
      );
    },
  },
);
