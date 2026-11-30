import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { EVENT_ACTOR_ROLES } from '../enums.js';
import { dottedTypeName, id, identifierName, inList, timestamptz } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';

/**
 * The append-only log of every state change. UPDATE, DELETE and TRUNCATE are
 * rejected by triggers. Feeds the expert timeline, notifications and
 * integrity signals.
 *
 * Payload rule: ids and non-personal facts only. Rows can never be erased, so
 * personal data must not be written here.
 */
export const events = pgTable(
  'events',
  {
    id: id(),
    occurredAt: timestamptz('occurred_at').notNull().defaultNow(),
    /** Null means the system did it (a worker, a webhook, a timer). */
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'restrict' }),
    actorRole: text('actor_role', { enum: EVENT_ACTOR_ROLES }).notNull(),
    /** `<entity>.<past_tense_verb>`, e.g. `application.submitted`. */
    type: text('type').notNull(),
    /** What the event is about, e.g. `application`. */
    subjectType: text('subject_type').notNull(),
    /** Id of the subject. Polymorphic, so it has no foreign key. */
    subjectId: uuid('subject_id').notNull(),
    /** The expert whose record this belongs on, if any. */
    expertId: uuid('expert_id').references(() => expertProfiles.userId, { onDelete: 'restrict' }),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Correlates the event with API logs. */
    requestId: text('request_id'),
  },
  (t) => [
    check('events_actor_role_check', inList('actor_role', EVENT_ACTOR_ROLES)),
    check('events_actor_check', sql`(actor_role = 'system') = (actor_user_id IS NULL)`),
    check('events_type_check', dottedTypeName('type')),
    check('events_subject_type_check', identifierName('subject_type')),
    index('events_expert_timeline_idx')
      .on(t.expertId, t.occurredAt.desc().nullsFirst())
      .where(sql`expert_id IS NOT NULL`),
    index('events_subject_idx').on(t.subjectType, t.subjectId, t.occurredAt.desc().nullsFirst()),
    index('events_actor_idx')
      .on(t.actorUserId, t.occurredAt.desc().nullsFirst())
      .where(sql`actor_user_id IS NOT NULL`),
    index('events_type_idx').on(t.type, t.occurredAt.desc().nullsFirst()),
  ],
);

export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
