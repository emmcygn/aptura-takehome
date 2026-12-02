import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  createdAt,
  id,
  identifierName,
  inList,
  jsonObject,
  timestamptz,
  updatedAt,
} from './columns.js';
import { users } from './identity.js';
import { projects } from './projects.js';
import { AI_ASSESSORS } from './quality.js';

/*
 * Rubrics ops designs for the AI assessor (the quality module). One rubric
 * per project or task type, with numbered versions. A version is a draft
 * until it scores something; from then on its content can't change (a
 * trigger refuses it), so ops makes a new version instead. The content is
 * an analytic rubric checked by `validateRubric` in `@aptura/domain`. See
 * docs/quality-rubric.md.
 */

/**
 * A rubric for one project, or for one kind of task (e.g. `protocol_review`)
 * across projects. Exactly one of the two.
 */
export const qualityRubrics = pgTable(
  'quality_rubrics',
  {
    id: id(),
    name: text('name').notNull(),
    projectId: uuid('project_id'),
    /** A lower-case identifier, e.g. `financial_model_check`. */
    taskType: text('task_type'),
    /** Null for seeded rubrics. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'quality_rubrics_project_fk',
      columns: [t.projectId],
      foreignColumns: [projects.id],
    }).onDelete('restrict'),
    unique('quality_rubrics_name_unique').on(t.name),
    check(
      'quality_rubrics_name_check',
      sql`length(btrim(name)) BETWEEN 3 AND 80 AND name = btrim(name)`,
    ),
    check('quality_rubrics_scope_check', sql`(project_id IS NULL) <> (task_type IS NULL)`),
    check(
      'quality_rubrics_task_type_check',
      sql`task_type IS NULL OR (${identifierName('task_type')} AND length(task_type) <= 60)`,
    ),
    index('quality_rubrics_project_idx')
      .on(t.projectId)
      .where(sql`project_id IS NOT NULL`),
    index('quality_rubrics_created_by_idx')
      .on(t.createdBy)
      .where(sql`created_by IS NOT NULL`),
  ],
);

export type QualityRubric = typeof qualityRubrics.$inferSelect;

/**
 * One version of a rubric. `content` is `{ task, passMark, criteria, anchors,
 * gates }`. `locked_at` is set by the first score; after that the content
 * never changes.
 */
export const qualityRubricVersions = pgTable(
  'quality_rubric_versions',
  {
    id: id(),
    rubricId: uuid('rubric_id').notNull(),
    version: smallint('version').notNull(),
    content: jsonb('content').notNull(),
    /** Who last saved it. Null for seeded versions. */
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    /** Set by the first score. A locked version is read-only. */
    lockedAt: timestamptz('locked_at'),
  },
  (t) => [
    foreignKey({
      name: 'quality_rubric_versions_rubric_fk',
      columns: [t.rubricId],
      foreignColumns: [qualityRubrics.id],
    }).onDelete('restrict'),
    unique('quality_rubric_versions_number_unique').on(t.rubricId, t.version),
    check('quality_rubric_versions_version_check', sql`version BETWEEN 1 AND 999`),
    check('quality_rubric_versions_content_check', jsonObject('content')),
    check('quality_rubric_versions_content_size_check', sql`octet_length(content::text) <= 200000`),
    index('quality_rubric_versions_updated_by_idx')
      .on(t.updatedBy)
      .where(sql`updated_by IS NOT NULL`),
  ],
);

export type QualityRubricVersion = typeof qualityRubricVersions.$inferSelect;

/**
 * One piece of work scored with a rubric version. Keeps the scores, never the
 * work's text: what was scored is named by a short label only.
 */
export const qualityRubricScores = pgTable(
  'quality_rubric_scores',
  {
    id: id(),
    rubricVersionId: uuid('rubric_version_id').notNull(),
    assessor: text('assessor', { enum: AI_ASSESSORS }).notNull(),
    /** Ops's short name for what was scored, e.g. `sample_03`. */
    label: text('label').notNull(),
    /** `{ <criterion key>: level }`. */
    levels: jsonb('levels').notNull(),
    /** Weighted, 0 to 100. Zero when a gate tripped. */
    overall: numeric('overall', { precision: 5, scale: 2, mode: 'number' }).notNull(),
    gatesTripped: text('gates_tripped')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Why the fake was used instead of Claude, e.g. `timeout`. */
    fallback: text('fallback'),
    scoredBy: uuid('scored_by').references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'quality_rubric_scores_version_fk',
      columns: [t.rubricVersionId],
      foreignColumns: [qualityRubricVersions.id],
    }).onDelete('restrict'),
    check('quality_rubric_scores_assessor_check', inList('assessor', AI_ASSESSORS)),
    check(
      'quality_rubric_scores_label_check',
      sql`length(btrim(label)) BETWEEN 1 AND 80 AND label = btrim(label)`,
    ),
    check('quality_rubric_scores_levels_check', jsonObject('levels')),
    check('quality_rubric_scores_overall_check', sql`overall BETWEEN 0 AND 100`),
    check(
      'quality_rubric_scores_fallback_check',
      sql`fallback IS NULL OR ${identifierName('fallback')}`,
    ),
    index('quality_rubric_scores_version_idx').on(t.rubricVersionId, t.createdAt),
    index('quality_rubric_scores_scored_by_idx')
      .on(t.scoredBy)
      .where(sql`scored_by IS NOT NULL`),
  ],
);

export type QualityRubricScore = typeof qualityRubricScores.$inferSelect;
