import { assignmentQualityReviews, notifications, projects, QUALITY_TIERS } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { emailIdFor } from '../../core/email/send-templated-email.js';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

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
  },
);
