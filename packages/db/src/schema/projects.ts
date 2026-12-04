import { sql } from 'drizzle-orm';
import { check, date, index, integer, pgTable, smallint, text, uuid } from 'drizzle-orm/pg-core';
import { PROJECT_STATUSES } from '../enums.js';
import { createdAt, id, inList, normalizedTags, updatedAt } from './columns.js';
import { users } from './identity.js';

/** A client engagement that needs experts. Archived, never deleted. */
export const projects = pgTable(
  'projects',
  {
    id: id(),
    name: text('name').notNull(),
    clientName: text('client_name'),
    description: text('description'),
    status: text('status', { enum: PROJECT_STATUSES }).notNull().default('draft'),
    requiredSkills: text('required_skills')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    requiredDomains: text('required_domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    headcountTarget: integer('headcount_target'),
    targetPassRatePct: smallint('target_pass_rate_pct'),
    startsOn: date('starts_on', { mode: 'string' }),
    endsOn: date('ends_on', { mode: 'string' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('projects_status_check', inList('status', PROJECT_STATUSES)),
    check('projects_name_not_blank_check', sql`length(btrim(name)) > 0`),
    check('projects_headcount_target_check', sql`headcount_target IS NULL OR headcount_target > 0`),
    check(
      'projects_target_pass_rate_pct_check',
      sql`target_pass_rate_pct IS NULL OR target_pass_rate_pct BETWEEN 1 AND 100`,
    ),
    check(
      'projects_dates_check',
      sql`ends_on IS NULL OR starts_on IS NULL OR ends_on >= starts_on`,
    ),
    check('projects_required_skills_check', normalizedTags('required_skills')),
    check('projects_required_domains_check', normalizedTags('required_domains')),
    index('projects_status_idx').on(t.status),
    index('projects_created_by_idx').on(t.createdBy),
    // The projects list and pickers: newest first, and the name search.
    index('projects_created_idx').on(t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index('projects_name_trgm_idx').using('gin', t.name.op('gin_trgm_ops')),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
