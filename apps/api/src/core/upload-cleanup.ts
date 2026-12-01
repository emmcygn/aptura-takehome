import { contracts, files, lockUserRows, newId, uploadObjects, type Db, type Tx } from '@aptura/db';
import { UPLOAD_TTL_SECONDS, type BlobStore } from '@aptura/ports';
import { and, eq, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';

type CleanupOptions = {
  limit: number;
  signal: AbortSignal;
  /** Enforced PUT completion bound. Null uses one grant lifetime of grace and keeps probing. */
  stagingPutCompletionMs: number | null;
};

const now = sql`clock_timestamp()`;
const shortly = sql`clock_timestamp() + interval '5 minutes'`;
const tomorrow = sql`clock_timestamp() + interval '1 day'`;

function stagingGraceSeconds(bound: number | null): number {
  return bound === null ? UPLOAD_TTL_SECONDS : bound / 1000;
}

function due(bound: number | null) {
  return and(
    isNotNull(uploadObjects.nextCleanupAt),
    sql`${uploadObjects.nextCleanupAt} <= ${now}`,
    or(
      eq(uploadObjects.kind, 'candidate'),
      eq(uploadObjects.kind, 'legacy_staging'),
      isNotNull(uploadObjects.cleanupToken),
      sql`${uploadObjects.nextCleanupAt} <= ${now} - make_interval(secs => ${stagingGraceSeconds(bound)})`,
    ),
  );
}

function heldEvidence(db: Db | Tx, fileId: typeof files.id | string) {
  return db
    .select({ id: contracts.id })
    .from(contracts)
    .where(
      and(
        eq(contracts.signedFileId, fileId),
        isNotNull(contracts.signedAt),
        isNull(contracts.holdReleasedAt),
      ),
    );
}

type Target = { fileId: string; ownerId: string; storageKey: string; managed: boolean };

/** The generic upload API can only sign the canonical key reserved by the upload migration. */
function unmanagedTombstone() {
  return sql`${files.deletedAt} IS NOT NULL AND ${files.purgedAt} IS NULL
    AND ${files.storageKey} ~ '^(cv|document|video)/'
    AND ${files.storageKey} <> ${files.kind} || '/' || ${files.ownerUserId} || '/' || ${files.id}`;
}

/**
 * Process a bounded batch. The indexed due time is the durable queue position.
 * Leases move failed work back in the queue and are recovered after a crash.
 */
export async function cleanUpUploads(
  db: Db,
  blob: Pick<BlobStore, 'delete' | 'head'>,
  { limit, signal, stagingPutCompletionMs }: CleanupOptions,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid cleanup limit');
  if (
    stagingPutCompletionMs !== null &&
    (!Number.isSafeInteger(stagingPutCompletionMs) || stagingPutCompletionMs < 0)
  ) {
    throw new RangeError('Invalid staging PUT completion bound');
  }
  signal.throwIfAborted();
  const ready = due(stagingPutCompletionMs);
  const batchSize = Math.min(limit, 100);
  const targets = await db.execute<Target>(sql`
    SELECT "fileId", "ownerId", "storageKey", managed FROM (
      (SELECT ${files.id} AS "fileId", ${files.ownerUserId} AS "ownerId",
          ${uploadObjects.storageKey} AS "storageKey", true AS managed,
          ${uploadObjects.nextCleanupAt} AS due_at
        FROM ${uploadObjects} JOIN ${files} ON ${files.id} = ${uploadObjects.fileId}
        WHERE ${ready}
          AND (${ne(files.storageKey, uploadObjects.storageKey)} OR NOT EXISTS (${heldEvidence(db, files.id)}))
        ORDER BY due_at, "storageKey" LIMIT ${batchSize})
      UNION ALL
      (SELECT ${files.id}, ${files.ownerUserId}, ${files.storageKey}, false, ${files.deletedAt}
        FROM ${files}
        WHERE ${unmanagedTombstone()}
          AND NOT EXISTS (SELECT 1 FROM public.upload_objects o
            WHERE o.file_id = ${files.id} AND o.storage_key = ${files.storageKey})
          AND NOT EXISTS (${heldEvidence(db, files.id)})
        ORDER BY ${files.deletedAt}, ${files.storageKey} LIMIT ${batchSize})
    ) AS due ORDER BY due_at, "storageKey" LIMIT ${batchSize}
  `);

  let failed = false;
  for (const target of targets) {
    signal.throwIfAborted();
    try {
      const leased = await db.transaction(
        (tx) => claimUploadCleanup(tx, target, stagingPutCompletionMs),
        { isolationLevel: 'read committed' },
      );
      if (leased === null) continue;
      signal.throwIfAborted();
      if (leased.deleteObject && (await blob.head(target.storageKey, signal)) !== undefined) {
        signal.throwIfAborted();
        await blob.delete(target.storageKey, signal);
      }
      signal.throwIfAborted();
      await db.transaction((tx) => acknowledgeUploadCleanup(tx, target, leased), {
        isolationLevel: 'read committed',
      });
    } catch {
      // Keep the lease for retry. Never log object addresses or SDK errors.
      failed = true;
    }
  }
  signal.throwIfAborted();
  if (failed) throw new Error('Upload cleanup did not finish its batch');
}

async function acknowledgeUploadCleanup(
  tx: Tx,
  target: Target,
  leased: { token: string; repeat: boolean },
) {
  await lockUserRows(tx, [target.ownerId], []);
  const [file] = await tx
    .select()
    .from(files)
    .where(eq(files.id, target.fileId))
    .for('no key update');
  if (file?.ownerUserId !== target.ownerId) return;
  const [updated] = await tx
    .update(uploadObjects)
    .set({ nextCleanupAt: leased.repeat ? tomorrow : null })
    .where(
      and(
        eq(uploadObjects.storageKey, target.storageKey),
        eq(uploadObjects.cleanupToken, leased.token),
      ),
    )
    .returning({ key: uploadObjects.storageKey });
  if (
    updated !== undefined &&
    file.storageKey === target.storageKey &&
    file.deletedAt !== null &&
    file.purgedAt === null
  ) {
    await tx.update(files).set({ purgedAt: now }).where(eq(files.id, file.id));
  }
}

async function claimUploadCleanup(tx: Tx, target: Target, bound: number | null) {
  await lockUserRows(tx, [target.ownerId], []);
  const [file] = await tx
    .select({
      id: files.id,
      ownerUserId: files.ownerUserId,
      storageKey: files.storageKey,
      deletedAt: files.deletedAt,
    })
    .from(files)
    .where(eq(files.id, target.fileId))
    .for('no key update');
  if (file?.ownerUserId !== target.ownerId) return null;
  if (!target.managed) {
    // Revalidate a generic candidate under the same file lock as managed claims.
    const [eligible] = await tx
      .select({ id: files.id })
      .from(files)
      .where(
        and(
          eq(files.id, file.id),
          eq(files.storageKey, target.storageKey),
          unmanagedTombstone(),
          notExists(heldEvidence(tx, files.id)),
        ),
      );
    if (eligible === undefined) return null;
    const token = newId();
    const [reserved] = await tx
      .insert(uploadObjects)
      .values({
        fileId: file.id,
        storageKey: target.storageKey,
        kind: 'candidate',
        nextCleanupAt: shortly,
        cleanupToken: token,
      })
      .onConflictDoNothing()
      .returning({ key: uploadObjects.storageKey });
    return reserved === undefined ? null : { token, deleteObject: true, repeat: false };
  }
  const key = eq(uploadObjects.storageKey, target.storageKey);
  const [object] = await tx
    .select()
    .from(uploadObjects)
    .where(and(key, due(bound)))
    .for('no key update');
  if (object === undefined) return null;
  const currentKey = file.storageKey === target.storageKey;
  if (currentKey) {
    // New evidence shares this file lock before linking. Read the holds in
    // a fresh statement after acquiring the lock.
    const [hold] = await heldEvidence(tx, file.id).limit(1);
    if (hold !== undefined) return null;
  }
  const activeKey = currentKey && file.deletedAt === null;
  if (object.kind === 'candidate' && activeKey) return null;

  const token = newId();
  if (object.kind !== 'candidate' && activeKey) {
    // Pending staging object. Tombstoning makes any in-flight confirmation
    // fail publication, even if its already-armed PUT finishes afterwards.
    await tx.update(files).set({ deletedAt: now }).where(eq(files.id, file.id));
    if (object.kind === 'legacy_staging') return null;
  }
  if (object.kind === 'legacy_staging' && object.cleanupToken === null) {
    // For legacy grants with unknown expiry, start from this observation of
    // the committed tombstone, and save that deadline before returning.
    await tx
      .update(uploadObjects)
      .set({
        cleanupToken: token,
        nextCleanupAt: sql`clock_timestamp() + make_interval(secs => ${UPLOAD_TTL_SECONDS + stagingGraceSeconds(bound)})`,
      })
      .where(key);
    return null;
  }
  await tx.update(uploadObjects).set({ cleanupToken: token, nextCleanupAt: shortly }).where(key);
  const unpublished = object.kind === 'candidate' && !currentKey;
  return {
    token,
    deleteObject: !unpublished || object.writeStartedAt !== null,
    // Storage may complete an ambiguous write after cancellation or process
    // death. Keep retrying its delete even after a successful response.
    repeat:
      (unpublished && object.writeStartedAt !== null) ||
      (object.kind !== 'candidate' && bound === null),
  };
}
