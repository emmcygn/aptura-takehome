import {
  applications,
  jobs,
  offers,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
} from '@aptura/db';
import { REMOVAL_REASONS } from '@aptura/db/enums';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const definitions = defineEvents({
  'project_assignment.created': {
    subjectType: 'project_assignment',
    payload: {
      projectId: f.id(),
      // Optional only so that old events can still be read. New events need all three.
      applicationId: f.optional(f.id()),
      consentId: f.optional(f.id()),
      overTarget: f.optional(f.boolean()),
    },
  },
  'project_assignment.removed': {
    subjectType: 'project_assignment',
    payload: {
      projectId: f.id(),
      // Seeded removals were saved before this field existed. New ones always send it.
      applicationId: f.optional(f.nullable(f.id())),
      reason: f.enum(REMOVAL_REASONS),
    },
  },
});

type TermsTable = typeof offers | typeof projectConsents | typeof projectAssignmentTerms;

const termsOf = (table: TermsTable) =>
  sql`(${table.rateMinor}, ${table.currency}, ${table.rateUnit}, ${table.hoursPerWeek}, ${table.startsOn})`;

export const assignmentEvents = withEventChecks(definitions, {
  /**
   * Record this after everything it names is saved: the active assignment and
   * its exact terms, with the consent already used. The consent must come from
   * the accepted offer on the same application, and the actor must be the ops
   * user who assigned the expert. Going over the target isn't allowed yet.
   */
  'project_assignment.created': async (tx, event, payload) => {
    const { projectId, applicationId, consentId, overTarget } = payload;
    if (
      event.actor?.role !== 'ops' ||
      event.expertId === undefined ||
      applicationId === undefined ||
      consentId === undefined ||
      overTarget !== false
    ) {
      return false;
    }
    const [saved] = await tx
      .select({ id: projectAssignments.id })
      .from(projectAssignments)
      .innerJoin(
        projectAssignmentTerms,
        eq(projectAssignmentTerms.assignmentId, projectAssignments.id),
      )
      .innerJoin(projectConsents, eq(projectConsents.id, projectAssignmentTerms.consentId))
      .innerJoin(
        offers,
        and(eq(offers.id, projectConsents.offerId), eq(offers.id, projectAssignments.offerId)),
      )
      .innerJoin(
        applications,
        and(
          eq(applications.id, offers.applicationId),
          eq(applications.id, projectAssignments.applicationId),
        ),
      )
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .where(
        and(
          eq(projectAssignments.id, event.subjectId),
          eq(projectAssignments.status, 'active'),
          eq(projectAssignments.assignedBy, event.actor.id),
          eq(projectAssignments.expertId, event.expertId),
          eq(projectConsents.expertId, event.expertId),
          eq(applications.expertId, event.expertId),
          eq(projectAssignments.projectId, projectId),
          eq(projectConsents.projectId, projectId),
          eq(offers.projectId, projectId),
          eq(jobs.projectId, projectId),
          eq(applications.id, applicationId),
          eq(projectConsents.id, consentId),
          eq(projectConsents.status, 'used'),
          eq(offers.status, 'accepted'),
          isNull(projectAssignmentTerms.overTargetReason),
          sql`${termsOf(projectAssignmentTerms)} IS NOT DISTINCT FROM ${termsOf(projectConsents)}`,
          sql`${termsOf(offers)} IS NOT DISTINCT FROM ${termsOf(projectConsents)}`,
        ),
      );
    return saved !== undefined;
  },
  'project_assignment.removed': async (tx, event, payload) => {
    if (event.actor?.role !== 'ops' || event.expertId === undefined) return false;
    const [saved] = await tx
      .select({ id: projectAssignments.id })
      .from(projectAssignments)
      .where(
        and(
          eq(projectAssignments.id, event.subjectId),
          eq(projectAssignments.expertId, event.expertId),
          eq(projectAssignments.projectId, payload.projectId),
          payload.applicationId == null
            ? isNull(projectAssignments.applicationId)
            : eq(projectAssignments.applicationId, payload.applicationId),
          eq(projectAssignments.status, 'removed'),
          eq(projectAssignments.removalReason, payload.reason),
          eq(projectAssignments.removedBy, event.actor.id),
        ),
      );
    return saved !== undefined;
  },
});
