import { sql } from 'drizzle-orm';
import { bigint, check, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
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
    check('files_sha256_check', sha256Hex('sha256')),
    check('files_purged_after_deleted_check', sql`purged_at IS NULL OR deleted_at IS NOT NULL`),
    index('files_owner_kind_idx').on(t.ownerUserId, t.kind),
    index('files_sha256_idx')
      .on(t.sha256)
      .where(sql`sha256 IS NOT NULL`),
  ],
);

export type File = typeof files.$inferSelect;
export type NewFile = typeof files.$inferInsert;
