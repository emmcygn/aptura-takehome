import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { assessmentTimestampRange } from './assessment-timestamps.js';
import { assessments } from './assessments.js';
import { createdAt, id } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';

export const assessmentAttemptGrants = pgTable(
  'assessment_attempt_grants',
  {
    id: id(),
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    assessmentId: uuid('assessment_id')
      .notNull()
      .references(() => assessments.id, { onDelete: 'restrict' }),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    requestId: uuid('request_id').notNull(),
    reason: text('reason'),
    inputHash: text('input_hash'),
    quotaFloor: integer('quota_floor').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('assessment_attempt_grants_request_unique').on(t.expertId, t.requestId),
    assessmentTimestampRange('assessment_attempt_grants', 'created_at'),
    check('assessment_attempt_grants_quota_floor_check', sql`quota_floor >= 1`),
    check(
      'assessment_attempt_grants_private_fields_check',
      sql`
    (reason IS NULL AND input_hash IS NULL) OR
    (reason IS NOT NULL AND input_hash IS NOT NULL AND
      length(reason) <= 1000 AND length(btrim(reason)) >= 10 AND input_hash ~ '^[0-9a-f]{64}$')
  `,
    ),
    index('assessment_attempt_grants_bucket_idx').on(t.expertId, t.assessmentId),
    index('assessment_attempt_grants_assessment_idx').on(t.assessmentId),
    index('assessment_attempt_grants_actor_idx').on(t.actorId),
  ],
);
