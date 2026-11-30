import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { INTEGRITY_SEVERITIES, INTEGRITY_SIGNAL_STATUSES } from '../enums.js';
import { createdAt, id, identifierName, inList, timestamptz, updatedAt } from './columns.js';
import { events } from './events.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';

/** A reason to doubt an expert's account, waiting for a human decision. */
export const integritySignals = pgTable(
  'integrity_signals',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    /** Open list, e.g. `duplicate_email`, `duplicate_phone`, `duplicate_cv`. */
    kind: text('kind').notNull(),
    severity: text('severity', { enum: INTEGRITY_SEVERITIES }).notNull().default('medium'),
    status: text('status', { enum: INTEGRITY_SIGNAL_STATUSES }).notNull().default('open'),
    /** The other account, for duplicate-account signals. */
    relatedExpertId: uuid('related_expert_id').references(() => expertProfiles.userId, {
      onDelete: 'restrict',
    }),
    sourceEventId: uuid('source_event_id').references(() => events.id, { onDelete: 'restrict' }),
    /** What matched; differs per kind. */
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'{}'::jsonb`),
    detectedAt: timestamptz('detected_at').notNull().defaultNow(),
    resolvedAt: timestamptz('resolved_at'),
    resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'restrict' }),
    resolutionNote: text('resolution_note'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('integrity_signals_kind_check', identifierName('kind')),
    check('integrity_signals_severity_check', inList('severity', INTEGRITY_SEVERITIES)),
    check('integrity_signals_status_check', inList('status', INTEGRITY_SIGNAL_STATUSES)),
    check('integrity_signals_resolved_check', sql`(status = 'open') = (resolved_at IS NULL)`),
    check(
      'integrity_signals_related_differs_check',
      sql`related_expert_id IS NULL OR related_expert_id <> expert_id`,
    ),
    // A detector that runs twice must not raise the same pair twice.
    uniqueIndex('integrity_signals_pair_idx')
      .on(t.expertId, t.kind, t.relatedExpertId)
      .where(sql`related_expert_id IS NOT NULL`),
    index('integrity_signals_expert_idx').on(t.expertId, t.detectedAt.desc().nullsFirst()),
    index('integrity_signals_open_queue_idx')
      .on(t.detectedAt)
      .where(sql`status = 'open'`),
    index('integrity_signals_related_expert_id_idx')
      .on(t.relatedExpertId)
      .where(sql`related_expert_id IS NOT NULL`),
    index('integrity_signals_source_event_id_idx')
      .on(t.sourceEventId)
      .where(sql`source_event_id IS NOT NULL`),
    index('integrity_signals_resolved_by_idx')
      .on(t.resolvedBy)
      .where(sql`resolved_by IS NOT NULL`),
  ],
);

export type IntegritySignal = typeof integritySignals.$inferSelect;
export type NewIntegritySignal = typeof integritySignals.$inferInsert;
