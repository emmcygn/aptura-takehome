import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, smallint, text, unique, uuid } from 'drizzle-orm/pg-core';
import { NOTIFICATION_CHANNELS, NOTIFICATION_STATUSES } from '../enums.js';
import { createdAt, dottedTypeName, id, inList, timestamptz } from './columns.js';
import { events } from './events.js';
import { users } from './identity.js';

/** One message to one user on one channel. Also the outbox for email. */
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    recipientUserId: uuid('recipient_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The event that caused the notification, if any. */
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'restrict' }),
    /** `<entity>.<past_tense_verb>`; usually the event type. */
    type: text('type').notNull(),
    channel: text('channel', { enum: NOTIFICATION_CHANNELS }).notNull(),
    status: text('status', { enum: NOTIFICATION_STATUSES }).notNull().default('pending'),
    title: text('title').notNull(),
    body: text('body'),
    /** Deep-link target and template variables; differs per type. */
    data: jsonb('data')
      .notNull()
      .default(sql`'{}'::jsonb`),
    attempts: smallint('attempts').notNull().default(0),
    lastError: text('last_error'),
    sentAt: timestamptz('sent_at'),
    readAt: timestamptz('read_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // Makes dispatch idempotent when the queue redelivers an event.
    unique('notifications_event_recipient_channel_unique').on(
      t.eventId,
      t.recipientUserId,
      t.channel,
    ),
    check('notifications_channel_check', inList('channel', NOTIFICATION_CHANNELS)),
    check('notifications_status_check', inList('status', NOTIFICATION_STATUSES)),
    check('notifications_type_check', dottedTypeName('type')),
    check('notifications_attempts_check', sql`attempts >= 0`),
    index('notifications_inbox_idx').on(t.recipientUserId, t.createdAt.desc().nullsFirst()),
    index('notifications_unread_idx')
      .on(t.recipientUserId, t.createdAt.desc().nullsFirst())
      .where(sql`channel = 'in_app' AND read_at IS NULL`),
    index('notifications_outbox_idx')
      .on(t.createdAt)
      .where(sql`status = 'pending'`),
  ],
);

export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
