import { sql } from 'drizzle-orm';
import { check, index, pgTable, primaryKey, smallint, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, id, timestamptz, updatedAt } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/** A scheduled group or one-to-one call for a project. */
export const projectCalls = pgTable(
  'project_calls',
  {
    id: id(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: ['group', 'one_to_one'] }).notNull(),
    title: text('title').notNull(),
    startsAt: timestamptz('starts_at').notNull(),
    durationMinutes: smallint('duration_minutes').notNull(),
    joinUrl: text('join_url'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('project_calls_kind_check', sql`kind IN ('group', 'one_to_one')`),
    check('project_calls_title_check', sql`length(btrim(title)) BETWEEN 1 AND 200`),
    check('project_calls_duration_minutes_check', sql`duration_minutes BETWEEN 5 AND 240`),
    check('project_calls_join_url_check', sql`join_url IS NULL OR join_url ~ '^https://'`),
    index('project_calls_project_starts_idx').on(t.projectId, t.startsAt),
    index('project_calls_created_by_idx').on(t.createdBy),
  ],
);

export const projectCallInvitees = pgTable(
  'project_call_invitees',
  {
    callId: uuid('call_id')
      .notNull()
      .references(() => projectCalls.id, { onDelete: 'cascade' }),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    emailedAt: timestamptz('emailed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.callId, t.expertId] }),
    index('project_call_invitees_expert_idx').on(t.expertId),
  ],
);

export type ProjectCall = typeof projectCalls.$inferSelect;
export type ProjectCallInvitee = typeof projectCallInvitees.$inferSelect;
