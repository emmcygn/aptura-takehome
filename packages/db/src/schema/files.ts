import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { FILE_KINDS } from '../enums.js';
import { createdAt, id, inList, sha256Hex, timestamptz } from './columns.js';
import { users } from './identity.js';

/** Metadata for an object in S3. The bytes never touch Postgres. */
export const files = pgTable(
  'files',
  {
    id: id(),
    /** The person the file is about; drives erasure. */
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: FILE_KINDS }).notNull(),
    storageKey: text('storage_key').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: text('sha256'),
    originalFilename: text('original_filename'),
    /** Null until the client confirms the presigned upload. */
    uploadedAt: timestamptz('uploaded_at'),
    /** When the bytes were checked and a server-owned key published. */
    checkedAt: timestamptz('checked_at'),
    /** Soft delete: the row stays as a tombstone, see docs/data-model.md. */
    deletedAt: timestamptz('deleted_at'),
    /** When the S3 object was actually removed. */
    purgedAt: timestamptz('purged_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('files_storage_key_unique').on(t.storageKey),
    // Target of the composite foreign keys that tie a linked file to its
    // expert. Erasure finds files by owner, so a link must never cross owners.
    unique('files_id_owner_unique').on(t.id, t.ownerUserId),
    check('files_kind_check', inList('kind', FILE_KINDS)),
    check('files_size_bytes_check', sql`size_bytes >= 0`),
    check(
      'files_checked_upload_check',
      sql`checked_at IS NULL OR
      (uploaded_at IS NOT NULL AND kind IN ('cv', 'document') AND size_bytes > 0)`,
    ),
    check('files_sha256_check', sha256Hex('sha256')),
    check('files_purged_after_deleted_check', sql`purged_at IS NULL OR deleted_at IS NOT NULL`),
    index('files_owner_kind_idx').on(t.ownerUserId, t.kind),
    index('files_sha256_idx')
      .on(t.sha256)
      .where(sql`sha256 IS NOT NULL`),
  ],
);

/** Retired final-prefix keys swept by the worker even before it creates a reservation. */
export function isWorkerOwnedFileKey() {
  return sql`${files.storageKey} ~ '^(cv|document|video)/'
    AND ${files.storageKey} <> ${files.kind} || '/' || ${files.ownerUserId} || '/' || ${files.id}`;
}

export type File = typeof files.$inferSelect;
export type NewFile = typeof files.$inferInsert;

// A key is reserved before it can be written outside Postgres. Keep the rows
// after cleanup so stale workers and late storage writes cannot reuse a key.
export const uploadObjects = pgTable(
  'upload_objects',
  {
    storageKey: text('storage_key').primaryKey(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => files.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: ['staging', 'legacy_staging', 'candidate'] }).notNull(),
    /** Null for a published candidate or a staging key whose cleanup finished. */
    nextCleanupAt: timestamptz('next_cleanup_at'),
    /** Durable fence before starting an external PUT. */
    writeStartedAt: timestamptz('write_started_at'),
    /** Set only after a definite reply from storage. */
    writeSettledAt: timestamptz('write_settled_at'),
    cleanupAttempts: integer('cleanup_attempts').default(0).notNull(),
    /** Once set, the key is permanently fenced from publication. */
    cleanupToken: uuid('cleanup_token'),
  },
  (t) => [
    check('upload_objects_kind_check', inList('kind', ['staging', 'legacy_staging', 'candidate'])),
    index('upload_objects_file_idx').on(t.fileId),
    index('upload_objects_due_idx')
      .on(t.nextCleanupAt, t.storageKey)
      .where(sql`next_cleanup_at IS NOT NULL`),
  ],
);
