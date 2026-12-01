import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { ASSIGNMENT_STATUSES, REMOVAL_REASONS } from '../enums.js';
import { applications } from './applications.js';
import { createdAt, id, inList, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';
import { offers } from './onboarding.js';
import { projects } from './projects.js';

/**
 * An expert staffed on a project. One active row per (project, expert); a
 * returning expert gets a new row, so each stint keeps its own history.
 */
export const projectAssignments = pgTable(
  'project_assignments',
  {
    id: id(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    /** The application that led here, if any; must be this expert's. */
    applicationId: uuid('application_id'),
    /** The accepted terms, if any. */
    offerId: uuid('offer_id').references(() => offers.id, { onDelete: 'restrict' }),
    status: text('status', { enum: ASSIGNMENT_STATUSES }).notNull().default('active'),
    roleTitle: text('role_title'),
    assignedBy: uuid('assigned_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    assignedAt: timestamptz('assigned_at').notNull().defaultNow(),
    endedAt: timestamptz('ended_at'),
    removalReason: text('removal_reason', { enum: REMOVAL_REASONS }),
    removalNote: text('removal_note'),
    removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'project_assignments_application_fk',
      columns: [t.applicationId, t.expertId],
      foreignColumns: [applications.id, applications.expertId],
    }).onDelete('restrict'),
    check('project_assignments_status_check', inList('status', ASSIGNMENT_STATUSES)),
    check(
      'project_assignments_removal_reason_check',
      sql`removal_reason IS NULL OR ${inList('removal_reason', REMOVAL_REASONS)}`,
    ),
    check(
      'project_assignments_removed_has_reason_check',
      sql`(status = 'removed') = (removal_reason IS NOT NULL)`,
    ),
    check('project_assignments_ended_at_check', sql`status = 'active' OR ended_at IS NOT NULL`),
    check(
      'project_assignments_ended_after_assigned_check',
      sql`ended_at IS NULL OR ended_at >= assigned_at`,
    ),
    uniqueIndex('project_assignments_one_active_idx')
      .on(t.projectId, t.expertId)
      .where(sql`status = 'active'`),
    index('project_assignments_project_status_idx').on(t.projectId, t.status),
    index('project_assignments_expert_idx').on(t.expertId, t.assignedAt.desc().nullsFirst()),
    index('project_assignments_application_idx')
      .on(t.applicationId, t.expertId)
      .where(sql`application_id IS NOT NULL`),
    index('project_assignments_offer_id_idx')
      .on(t.offerId)
      .where(sql`offer_id IS NOT NULL`),
    index('project_assignments_assigned_by_idx').on(t.assignedBy),
    index('project_assignments_removed_by_idx')
      .on(t.removedBy)
      .where(sql`removed_by IS NOT NULL`),
  ],
);

export type ProjectAssignment = typeof projectAssignments.$inferSelect;
export type NewProjectAssignment = typeof projectAssignments.$inferInsert;
