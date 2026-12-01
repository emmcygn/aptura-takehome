import {
  contracts,
  files,
  isWorkerOwnedFileKey,
  lockUserRows,
  newId,
  uploadObjects,
  type Db,
  type Tx,
} from '@aptura/db';
import { UPLOAD_TTL_SECONDS, type BlobStore } from '@aptura/ports';
import type { RecoveryFence } from './recovery/fence.js';
import { and, eq, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';

type CleanupOptions = {
  limit: number;
  signal: AbortSignal;
  fence?: RecoveryFence;
};

const now = sql`clock_timestamp()`;
const shortly = sql`clock_timestamp() + interval '5 minutes'`;
// The last visit is reserved for writes whose result is still unknown after the normal probes.
const PROBE_DELAYS_SECONDS = [60, 300, 1800, 3600] as const;

function due() {
  return and(
    isNotNull(uploadObjects.nextCleanupAt),
    sql`${uploadObjects.nextCleanupAt} <= ${now}`,
    or(
      eq(uploadObjects.kind, 'candidate'),
      eq(uploadObjects.kind, 'legacy_staging'),
      isNotNull(uploadObjects.cleanupToken),
      sql`${uploadObjects.nextCleanupAt} <= ${now} - make_interval(secs => ${UPLOAD_TTL_SECONDS})`,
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
    AND ${isWorkerOwnedFileKey()}`;
}

/**
 * Process a bounded batch. The indexed due time is the durable queue position.
 * Leases move failed work back in the queue and are recovered after a crash.
 */
export async function cleanUpUploads(
  db: Db,
  blob: Pick<BlobStore, 'delete' | 'head'>,
  { limit, signal, fence }: CleanupOptions,
): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid cleanup limit');
  signal.throwIfAborted();
  const ready = due();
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

  const write: RecoveryFence['write'] =
    fence === undefined
      ? (work) => db.transaction(work, { isolationLevel: 'read committed' })
      : fence.write;

  let failed = false;
  const handle = async (target: Target) => {
    signal.throwIfAborted();
    try {
      const leased = await write((tx) => claimUploadCleanup(tx, target));
      if (leased === null) return;
      signal.throwIfAborted();
      if (leased.deleteObject && (await blob.head(target.storageKey, signal)) !== undefined) {
        signal.throwIfAborted();
        await blob.delete(target.storageKey, signal);
      }
      signal.throwIfAborted();
      await write((tx) => acknowledgeUploadCleanup(tx, target, leased));
    } catch {
      // Keep the lease for retry. Never log object addresses or SDK errors.
      failed = true;
    }
  };
  for (let start = 0; start < targets.length; start += 8) {
    await Promise.all(targets.slice(start, start + 8).map(handle));
  }
  signal.throwIfAborted();
  if (failed) throw new Error('Upload cleanup did not finish its batch');
}

async function acknowledgeUploadCleanup(
  tx: Tx,
  target: Target,
  leased: { token: string; delay: number | undefined; unknownWrite?: boolean },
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
    .set({
      cleanupAttempts: sql`${uploadObjects.cleanupAttempts} + 1`,
      // A definitive reply can land after HEAD but before acknowledgement.
      // In that case one final cleanup sees the now-settled write.
      nextCleanupAt: sql`CASE
        WHEN ${leased.unknownWrite ?? false} AND ${uploadObjects.writeSettledAt} IS NOT NULL
        THEN clock_timestamp()
        ELSE ${
          leased.delay === undefined
            ? sql`NULL::timestamptz`
            : sql`clock_timestamp() + make_interval(secs => ${leased.delay})`
        } END`,
    })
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

async function claimUploadCleanup(tx: Tx, target: Target) {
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
    return reserved === undefined ? null : { token, deleteObject: true, delay: undefined };
  }
  const key = eq(uploadObjects.storageKey, target.storageKey);
  const [object] = await tx
    .select()
    .from(uploadObjects)
    .where(and(key, due()))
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
        nextCleanupAt: sql`clock_timestamp() + make_interval(secs => ${2 * UPLOAD_TTL_SECONDS})`,
      })
      .where(key);
    return null;
  }
  await tx.update(uploadObjects).set({ cleanupToken: token, nextCleanupAt: shortly }).where(key);
  const unpublished = object.kind === 'candidate' && !currentKey;
  const unknownWrite =
    unpublished && object.writeStartedAt !== null && object.writeSettledAt === null;
  return {
    token,
    deleteObject: !unpublished || object.writeStartedAt !== null,
    unknownWrite,
    delay:
      object.kind !== 'candidate' || unknownWrite
        ? PROBE_DELAYS_SECONDS[object.cleanupAttempts]
        : undefined,
  };
}
