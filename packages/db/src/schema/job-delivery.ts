import { sql } from 'drizzle-orm';
import { check, index, integer, jsonb, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, dottedTypeName, id, jsonObject, sha256Hex, timestamptz } from './columns.js';

/**
 * Transactional outbox for background jobs. A row is written in the same
 * transaction as the change that caused it; the relay in the worker sends it
 * to the queue and sets `sent_at`. An unsent row is retried until it is sent,
 * never dropped.
 *
 * Payload rule: ids and non-personal facts only, as for `events`.
 */
export const outboxMessages = pgTable(
  'outbox_messages',
  {
    /** Also the job id handlers de-duplicate on, however often the row is sent. */
    id: id(),
    jobName: text('job_name').notNull(),
    payload: jsonb('payload').notNull(),
    /** The API request or job that queued this one; correlates with logs. */
    requestId: text('request_id'),
    /**
     * When the row may next be claimed. Claiming pushes it into the future (the
     * lease), so a relay that crashes gives its rows back without any cleanup.
     */
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    /** Set by each claim. Only the holder of the latest claim may settle the row. */
    leaseToken: uuid('lease_token'),
    attempts: integer('attempts').notNull().default(0),
    /** Error name and code of the last failure. Never a message: those can quote data. */
    lastError: text('last_error'),
    sentAt: timestamptz('sent_at'),
    completedAt: timestamptz('completed_at'),
    quarantinedAt: timestamptz('quarantined_at'),
    availableAt: timestamptz('available_at').notNull().defaultNow(),
    mutationKeyHash: text('mutation_key_hash').unique('outbox_messages_mutation_key_unique'),
    fingerprint: text('fingerprint'),
    createdAt: createdAt(),
  },
  (t) => [
    check('outbox_messages_job_name_check', dottedTypeName('job_name')),
    check('outbox_messages_payload_object_check', jsonObject('payload')),
    check('outbox_messages_payload_size_check', sql`octet_length(payload::text) <= 8192`),
    check('outbox_messages_mutation_key_hash_check', sha256Hex('mutation_key_hash')),
    check('outbox_messages_fingerprint_check', sha256Hex('fingerprint')),
    check(
      'outbox_messages_mutation_key_fingerprint_check',
      sql`mutation_key_hash IS NULL OR fingerprint IS NOT NULL`,
    ),
    check('outbox_messages_attempts_check', sql`attempts >= 0`),
    // The relay's claim query. Holds only unsent rows, so it stays tiny.
    index('outbox_messages_due_idx')
      .on(t.nextAttemptAt, t.id)
      .where(sql`sent_at IS NULL AND completed_at IS NULL AND quarantined_at IS NULL`),
    index('outbox_messages_completed_at_idx')
      .on(t.completedAt)
      .where(sql`completed_at IS NOT NULL`),
    index('outbox_messages_unsent_age_idx')
      .on(t.availableAt)
      .where(sql`sent_at IS NULL AND completed_at IS NULL AND quarantined_at IS NULL`),
    index('outbox_messages_quarantined_idx')
      .on(t.quarantinedAt)
      .where(sql`quarantined_at IS NOT NULL AND completed_at IS NULL`),
    index('outbox_messages_sent_unresolved_idx')
      .on(t.sentAt)
      .where(sql`sent_at IS NOT NULL AND completed_at IS NULL AND quarantined_at IS NULL`),
    index('outbox_messages_unresolved_idx')
      .on(t.id)
      .where(sql`completed_at IS NULL`),
  ],
);

export type OutboxMessage = typeof outboxMessages.$inferSelect;

/**
 * Jobs whose database changes have been applied. Inserted in the same
 * transaction as those changes, which is what makes them happen once.
 */
export const processedJobs = pgTable(
  'processed_jobs',
  {
    /** Which effect was applied; one job may have several. */
    effect: text('effect').notNull(),
    /** The outbox id, or the queue's message id for a job sent without one. */
    jobId: text('job_id').notNull(),
    fingerprint: text('fingerprint'),
    processedAt: timestamptz('processed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'processed_jobs_pk', columns: [t.jobId, t.effect] }),
    check('processed_jobs_fingerprint_check', sha256Hex('fingerprint')),
    index('processed_jobs_processed_at_idx').on(t.processedAt),
  ],
);

/** Claimed `dedupeKey`s. The key itself is hashed because callers choose it. */
export const jobDedupeKeys = pgTable(
  'job_dedupe_keys',
  {
    keyHash: text('key_hash').primaryKey(),
    token: uuid('token').notNull().defaultRandom(),
    fingerprint: text('fingerprint'),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('job_dedupe_keys_key_hash_check', sha256Hex('key_hash')),
    check('job_dedupe_keys_fingerprint_check', sha256Hex('fingerprint')),
    index('job_dedupe_keys_expires_at_idx').on(t.expiresAt),
  ],
);
