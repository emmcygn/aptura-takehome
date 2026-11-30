import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { applications } from './applications.js';
import { createdAt, id, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/** A free-text note ops staff keep on an expert. Internal only. */
export const notes = pgTable(
  'notes',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    authorUserId: uuid('author_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** Optional context: the application the note was written on. */
    applicationId: uuid('application_id').references(() => applications.id, {
      onDelete: 'set null',
    }),
    /** Optional context: the project the note was written on. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    /** Soft delete: kept for the audit trail, see docs/data-model.md. */
    deletedAt: timestamptz('deleted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('notes_body_not_blank_check', sql`deleted_at IS NOT NULL OR length(btrim(body)) > 0`),
    index('notes_expert_idx').on(t.expertId, t.createdAt.desc().nullsFirst()),
    index('notes_author_user_id_idx').on(t.authorUserId),
    index('notes_application_id_idx')
      .on(t.applicationId)
      .where(sql`application_id IS NOT NULL`),
    index('notes_project_id_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
  ],
);

export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
