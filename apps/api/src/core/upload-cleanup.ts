import { contracts, files, lockUserRows, newId, uploadObjects, type Db, type Tx } from '@aptura/db';
import { UPLOAD_TTL_SECONDS, type BlobStore } from '@aptura/ports';
import { and, asc, eq, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';

type CleanupOptions = {
  limit: number;
  signal: AbortSignal;
  /** Upper bound enforced by storage or ingress, including in-flight presigned PUTs. */
  stagingPutCompletionMs: number | null;
};

const now = sql`clock_timestamp()`;
const shortly = sql`clock_timestamp() + interval '5 minutes'`;
const tomorrow = sql`clock_timestamp() + interval '1 day'`;

function due(bound: number | null) {
  return and(
    isNotNull(uploadObjects.nextCleanupAt),
    sql`${uploadObjects.nextCleanupAt} <= ${now}`,
    or(
      eq(uploadObjects.kind, 'candidate'),
      bound === null
        ? undefined
        : or(
            eq(uploadObjects.kind, 'legacy_staging'),
            isNotNull(uploadObjects.cleanupToken),
            sql`${uploadObjects.nextCleanupAt} <= ${now} - make_interval(secs => ${bound / 1000})`,
          ),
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

type Target = { fileId: string; ownerId: string; storageKey: string };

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
  const targets = await db
    .select({
      fileId: files.id,
      ownerId: files.ownerUserId,
      storageKey: uploadObjects.storageKey,
    })
    .from(uploadObjects)
    .innerJoin(files, eq(files.id, uploadObjects.fileId))
    .where(
      and(
        ready,
        or(ne(files.storageKey, uploadObjects.storageKey), notExists(heldEvidence(db, files.id))),
      ),
    )
    .orderBy(asc(uploadObjects.nextCleanupAt), asc(uploadObjects.storageKey))
    .limit(Math.min(limit, 100));

  let failed = false;
  for (const target of targets) {
    signal.throwIfAborted();
    try {
      const leased = await db.transaction((tx) =>
        claimUploadCleanup(tx, target, stagingPutCompletionMs),
      );
      if (leased === null) continue;
      signal.throwIfAborted();
      if (leased.deleteObject) {
        // A HEAD on repeat work avoids piling up delete markers on versioned
        // storage. If absence cannot be established, retry the delete.
        const present =
          !leased.repeat ||
          (await blob.head(target.storageKey).then(
            (meta) => meta !== undefined,
            () => true,
          ));
        signal.throwIfAborted();
        if (present) await blob.delete(target.storageKey);
      }
      signal.throwIfAborted();
      await db.transaction((tx) => acknowledgeUploadCleanup(tx, target, leased));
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
    .select()
    .from(files)
    .where(eq(files.id, target.fileId))
    .for('no key update');
  if (file?.ownerUserId !== target.ownerId) return null;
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
    if (bound === null) return null;
    // For legacy grants with unknown expiry, start from this observation of
    // the committed tombstone, and save that deadline before returning.
    await tx
      .update(uploadObjects)
      .set({
        cleanupToken: token,
        nextCleanupAt: sql`clock_timestamp() + make_interval(secs => ${UPLOAD_TTL_SECONDS + bound / 1000})`,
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
    repeat: unpublished && object.writeStartedAt !== null,
  };
}
