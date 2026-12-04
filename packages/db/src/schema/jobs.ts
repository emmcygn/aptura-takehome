import { sql } from 'drizzle-orm';
import {
  char,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { JOB_RATE_UNITS, JOB_STATUSES, STEP_KINDS } from '../enums.js';
import { assessments } from './assessments.js';
import {
  assessmentIffAssessmentKind,
  createdAt,
  currencyCode,
  id,
  inList,
  normalizedTags,
  timestamptz,
  updatedAt,
} from './columns.js';
import { users } from './identity.js';
import { projects } from './projects.js';

/** A listing experts apply to. `project_id` null means an evergreen talent-pool listing. */
export const jobs = pgTable(
  'jobs',
  {
    id: id(),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    description: text('description').notNull(),
    status: text('status', { enum: JOB_STATUSES }).notNull().default('draft'),
    skills: text('skills')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    domains: text('domains')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Advertised range in minor units of `rate_currency` per `rate_unit`. */
    rateMinMinor: integer('rate_min_minor'),
    rateMaxMinor: integer('rate_max_minor'),
    rateCurrency: char('rate_currency', { length: 3 }),
    rateUnit: text('rate_unit', { enum: JOB_RATE_UNITS }),
    expectedUnits: smallint('expected_units'),
    publishedAt: timestamptz('published_at'),
    closedAt: timestamptz('closed_at'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('jobs_status_check', inList('status', JOB_STATUSES)),
    check('jobs_title_not_blank_check', sql`length(btrim(title)) > 0`),
    check(
      'jobs_rate_range_check',
      sql`(rate_min_minor IS NULL OR rate_min_minor >= 0)
        AND (rate_max_minor IS NULL OR rate_max_minor >= 0)
        AND (rate_min_minor IS NULL OR rate_max_minor IS NULL OR rate_min_minor <= rate_max_minor)`,
    ),
    check(
      'jobs_rate_pair_check',
      sql`(rate_min_minor IS NOT NULL OR rate_max_minor IS NOT NULL) = (rate_currency IS NOT NULL)`,
    ),
    check('jobs_rate_currency_check', currencyCode('rate_currency')),
    check('jobs_rate_unit_check', inList('rate_unit', JOB_RATE_UNITS)),
    check(
      'jobs_expected_units_check',
      sql`expected_units IS NULL OR expected_units BETWEEN 1 AND 2000`,
    ),
    check(
      'jobs_rate_unit_pair_check',
      sql`(rate_min_minor IS NOT NULL OR rate_max_minor IS NOT NULL) = (rate_unit IS NOT NULL)`,
    ),
    check('jobs_published_at_check', sql`status <> 'published' OR published_at IS NOT NULL`),
    check('jobs_closed_at_check', sql`status <> 'closed' OR closed_at IS NOT NULL`),
    check('jobs_skills_check', normalizedTags('skills')),
    check('jobs_domains_check', normalizedTags('domains')),
    index('jobs_project_id_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
    index('jobs_created_by_idx').on(t.createdBy),
    index('jobs_listing_idx').on(t.status, t.publishedAt.desc().nullsFirst()),
  ],
);

export type Job = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;

/** One ordered step a job asks for. */
export const jobSteps = pgTable(
  'job_steps',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    /** 1-based order within the job. */
    position: smallint('position').notNull(),
    kind: text('kind', { enum: STEP_KINDS }).notNull(),
    /** The assessment to run, for `assessment` and `project_test` steps. */
    assessmentId: uuid('assessment_id').references(() => assessments.id, { onDelete: 'restrict' }),
    /** Per-kind settings owned by the team that owns the step kind. */
    config: jsonb('config')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('job_steps_job_position_unique').on(t.jobId, t.position),
    // Target of the composite foreign key from application_steps.
    unique('job_steps_id_job_unique').on(t.id, t.jobId),
    unique('job_steps_job_kind_assessment_unique')
      .on(t.jobId, t.kind, t.assessmentId)
      .nullsNotDistinct(),
    check('job_steps_kind_check', inList('kind', STEP_KINDS)),
    check('job_steps_position_check', sql`position >= 1`),
    check('job_steps_assessment_check', assessmentIffAssessmentKind()),
    index('job_steps_assessment_id_idx')
      .on(t.assessmentId)
      .where(sql`assessment_id IS NOT NULL`),
  ],
);

export type JobStep = typeof jobSteps.$inferSelect;
export type NewJobStep = typeof jobSteps.$inferInsert;
