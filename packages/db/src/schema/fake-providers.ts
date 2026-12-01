import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt, jsonObject, timestamptz } from './columns.js';
import { expertProfiles } from './experts.js';

/** An opaque reference survives cleanup. A reference without state is closed. */
export const fakeOperations = pgTable('fake_operations', { ref: text('ref').primaryKey() }, (t) => [
  check(
    'fake_operations_ref_check',
    sql`${t.ref} ~ '^fake-(idv|env)-[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
  ),
]);

/**
 * What the fake identity and e-sign providers know, standing in for the
 * vendor's own database. Holds personal data (the signer, the contract text),
 * so erasure deletes it. Empty when real providers are configured.
 */
export const fakeProviderStates = pgTable(
  'fake_provider_states',
  {
    /** The provider reference, e.g. `fake-idv-...` or `fake-env-...`. */
    ref: text('ref').primaryKey(),
    /** Whose check or contract it is: the only person who may open its page. */
    expertId: uuid('expert_id')
      .notNull()
      .references(() => expertProfiles.userId, { onDelete: 'cascade' }),
    /** Shaped by the fake adapter that wrote it, which validates it on read. */
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check('fake_provider_states_value_object_check', jsonObject('value')),
    index('fake_provider_states_expert_id_idx').on(t.expertId),
    index('fake_provider_states_created_at_idx').on(t.createdAt),
  ],
);

/** Temporary signing keys, including key-only cleanup records that outlive erasure. */
export const fakePdfArtifacts = pgTable(
  'fake_pdf_artifacts',
  {
    storageKey: text('storage_key').primaryKey(),
    // Cleared when promotion is fenced. No FK: crash recovery outlives its parent.
    envelopeRef: text('envelope_ref'),
    // Keeps cleanup by operation repeatable after the key is detached.
    cleanupRef: text('cleanup_ref'),
    cleanupToken: uuid('cleanup_token'),
    cleanupAttempts: integer('cleanup_attempts').default(0).notNull(),
    uploadUntil: timestamptz('upload_until').notNull(),
    nextCleanupAt: timestamptz('next_cleanup_at'),
    // An aborted client cannot prove that storage will never finish the PUT.
    canPromote: boolean('can_promote').notNull(),
    retryDelete: boolean('retry_delete').notNull(),
  },
  (t) => [
    check('fake_pdf_artifacts_storage_key_check', sql`storage_key LIKE 'document/contracts/%'`),
    index('fake_pdf_artifacts_envelope_idx')
      .on(t.envelopeRef, t.uploadUntil)
      .where(sql`envelope_ref IS NOT NULL`),
    index('fake_pdf_artifacts_cleanup_ref_idx')
      .on(t.cleanupRef)
      .where(sql`cleanup_ref IS NOT NULL`),
    index('fake_pdf_artifacts_cleanup_idx').on(t.nextCleanupAt, t.storageKey),
  ],
);
