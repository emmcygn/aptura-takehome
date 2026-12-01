import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { EVENT_ACTOR_ROLES } from '../enums.js';
import { dottedTypeName, id, identifierName, inList, jsonObject, timestamptz } from './columns.js';
import { expertProfiles } from './experts.js';
import { users } from './identity.js';

/**
 * The append-only log of every state change. UPDATE, DELETE and TRUNCATE are
 * rejected by triggers. Feeds the expert timeline, notifications and
 * integrity signals.
 *
 * Payload rule: ids, enums, numbers, booleans and dates only. No free text and
 * no contact details. Rows can never be erased, and the database cannot tell
 * personal data from anything else: it would store an email address here and
 * keep it for good. The API's `recordEvent` enforces the rule by accepting only
 * registered event types with strict payloads, so write events through it.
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
    // Shape and size only, not content. The cap limits how much can be parked
    // in a row that can never be erased; it does not keep personal data out.
    check('events_payload_object_check', jsonObject('payload')),
    check('events_payload_size_check', sql`octet_length(payload::text) <= 8192`),
    // `id` breaks ties: events written in one transaction share `occurred_at`
    // (now() is the transaction start), and keyset paging needs a total order.
    index('events_expert_timeline_idx')
      .on(t.expertId, t.occurredAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`expert_id IS NOT NULL`),
    index('events_subject_idx').on(
      t.subjectId,
      t.occurredAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('events_actor_idx')
      .on(t.actorUserId, t.occurredAt.desc().nullsFirst())
      .where(sql`actor_user_id IS NOT NULL`),
    // Time-range scans (reports, retention). Rows arrive in time order, so a
    // block-range index stays a few hundred kB however large the table gets.
    index('events_occurred_at_brin_idx').using('brin', t.occurredAt),
  ],
);

export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
