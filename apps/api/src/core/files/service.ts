import { files, newId, users, type File, type Tx, type UserRole } from '@aptura/db';
import { assertUploadAllowed } from '@aptura/ports';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { rethrowDatabaseError } from '../../errors.js';
import type { FileViewPurpose } from '../core-events.js';
import { AppError } from '../errors/app-error.js';
import { checkRequestDeadline } from '../http/deadline.js';
import { recordEvent } from '../events/record-event.js';
import { consumeRateLimit, type RateLimit } from '../rate-limit.js';
import { retryableTransaction } from '../transaction.js';

export const UPLOAD_PURPOSES = ['cv', 'video', 'document'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

/**
 * What each role may upload. Experts send their CV, interview recordings and
 * supporting documents. Ops only handles documents: a CV or a recording is
 * always the expert's own.
 */
const PURPOSES_BY_ROLE: Record<UserRole, readonly UploadPurpose[]> = {
  expert: ['cv', 'video', 'document'],
  ops: ['document'],
};

const UPLOAD_REQUEST_LIMIT: RateLimit = {
  name: 'files.request_upload',
  limit: 30,
  windowSeconds: 15 * 60,
};

const VIEW_LIMITS = {
  file: { name: 'files.view.file', limit: 30, windowSeconds: 15 * 60 },
  actor: { name: 'files.view.actor', limit: 300, windowSeconds: 15 * 60 },
} satisfies Record<string, RateLimit>;

/** Long enough to start a download, too short to be worth passing on. */
const VIEW_TTL_SECONDS = 60;

type User = NonNullable<Context['user']>;

const expertIdOf = (user: User) => (user.role === 'expert' ? user.id : undefined);

/** One answer for "no such file" and "not yours", so ids cannot be probed. */
const fileNotFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'file_not_found',
    message: 'This file does not exist.',
  });

/**
 * Reserves a file and returns a presigned PUT for it. The signature covers the
 * declared media type and the exact size. It does not validate the content.
 * The client can replay this PUT until expiry, including after confirmation.
 */
export async function requestUpload(
  ctx: Context,
  user: User,
  input: { purpose: UploadPurpose; contentType: string; bytes: number },
): Promise<{ fileId: string; url: string; headers: Record<string, string> }> {
  if (!PURPOSES_BY_ROLE[user.role].includes(input.purpose)) {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'upload_not_allowed',
      message: 'This upload is not allowed.',
    });
  }
  const fileId = newId();
  // Only ids: a file name is personal data, and the user controls it.
  const upload = {
    key: `${input.purpose}/${user.id}/${fileId}`,
    contentType: input.contentType,
    maxBytes: input.bytes,
  };
  assertUploadAllowed(upload);
  await consumeRateLimit(ctx, UPLOAD_REQUEST_LIMIT, [user.id]);
  const presigned = await ctx.ports.blob.presignUpload(upload);
  checkRequestDeadline(ctx.deadline);

  await retryableTransaction(ctx.db, async (tx) => {
    await lockFileUsers(tx, [user.id], user);
    await tx.insert(files).values({
      id: fileId,
      ownerUserId: user.id,
      kind: input.purpose,
      storageKey: upload.key,
      contentType: input.contentType,
      sizeBytes: input.bytes,
    });
    await recordEvent(tx, {
      actor: user,
      type: 'file.upload_requested',
      subjectType: 'file',
      subjectId: fileId,
      expertId: expertIdOf(user),
      payload: { kind: input.purpose },
    });
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);
  return { fileId, ...presigned };
}

/**
 * Marks the caller's own file as uploaded, once the stored object exists with
 * the declared size and media type. Safe to call again. T5b will validate
 * bytes and publish an immutable final copy before treating them as evidence.
 */
export async function confirmUpload(ctx: Context, user: User, fileId: string): Promise<void> {
  const [file] = await ctx.db
    .select()
    .from(files)
    .where(and(eq(files.id, fileId), eq(files.ownerUserId, user.id), isNull(files.deletedAt)));
  if (file === undefined) throw fileNotFound();
  if (file.uploadedAt !== null) return;

  const stored = await ctx.ports.blob.head(file.storageKey);
  if (stored === undefined) {
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'upload_missing',
      message: 'The file has not been uploaded yet.',
    });
  }
  if (stored.sizeBytes !== file.sizeBytes || stored.contentType !== file.contentType) {
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'upload_mismatch',
      message: 'The uploaded file is not the one that was announced. Please upload it again.',
    });
  }
  checkRequestDeadline(ctx.deadline);
  await retryableTransaction(ctx.db, async (tx) => {
    await markUploaded(tx, user, file);
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);
}

/** Changes nothing if another request confirmed the file first. */
async function markUploaded(tx: Tx, user: User, file: File): Promise<void> {
  await lockFileUsers(tx, [user.id], user);
  const [updated] = await tx
    .update(files)
    .set({ uploadedAt: sql`now()` })
    .where(
      and(
        eq(files.id, file.id),
        eq(files.ownerUserId, user.id),
        eq(files.storageKey, file.storageKey),
        eq(files.contentType, file.contentType),
        eq(files.sizeBytes, file.sizeBytes),
        isNull(files.uploadedAt),
        isNull(files.deletedAt),
      ),
    )
    .returning({ id: files.id });
  if (updated === undefined) {
    const [current] = await tx
      .select({ deletedAt: files.deletedAt, uploadedAt: files.uploadedAt })
      .from(files)
      .where(eq(files.id, file.id));
    // The file may have been deleted or changed while storage was checked.
    if (current === undefined || current.deletedAt !== null || current.uploadedAt === null)
      throw fileNotFound();
    return;
  }
  await recordEvent(tx, {
    actor: user,
    type: 'file.uploaded',
    subjectType: 'file',
    subjectId: file.id,
    expertId: expertIdOf(user),
    payload: { kind: file.kind },
  });
}

/**
 * A short-lived link to an uploaded file. Experts get links to their own files
 * only. Ops can open any file, and each link is recorded before it is returned.
 */
export async function createViewUrl(
  ctx: Context,
  user: User,
  fileId: string,
  purpose: FileViewPurpose,
): Promise<{ url: string; expiresInSeconds: number }> {
  const [file] = await ctx.db
    .select({
      id: files.id,
      storageKey: files.storageKey,
      uploadedAt: files.uploadedAt,
      ownerId: files.ownerUserId,
    })
    .from(files)
    .innerJoin(users, eq(users.id, files.ownerUserId))
    .where(and(eq(files.id, fileId), isNull(files.deletedAt)));
  if (
    file === undefined ||
    file.uploadedAt === null ||
    (user.role === 'expert' && file.ownerId !== user.id)
  ) {
    throw fileNotFound();
  }

  await retryableTransaction(ctx.db, async (tx) => {
    const deps = { db: tx, env: ctx.env };
    // Roll back both hits if either limit refuses the request.
    await consumeRateLimit(deps, VIEW_LIMITS.actor, [user.id]);
    await consumeRateLimit(deps, VIEW_LIMITS.file, [user.id, fileId]);
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);

  const url = await ctx.ports.blob.presignDownload(file.storageKey, VIEW_TTL_SECONDS);
  checkRequestDeadline(ctx.deadline);
  // Sign first, keeping the link local. Order authorization and the audit
  // against logical deletion before releasing the link to the caller.
  await retryableTransaction(ctx.db, async (tx) => {
    const lockedUsers = await lockFileUsers(tx, [user.id, file.ownerId], user);
    const owner = lockedUsers.find(({ id }) => id === file.ownerId);
    const [current] = await tx
      .select()
      .from(files)
      .where(and(eq(files.id, fileId), isNull(files.deletedAt)))
      .for('update');
    if (
      current === undefined ||
      current.uploadedAt === null ||
      current.ownerUserId !== file.ownerId ||
      current.storageKey !== file.storageKey ||
      owner === undefined
    ) {
      throw fileNotFound();
    }
    await recordEvent(tx, {
      actor: user,
      type: 'file.viewed',
      subjectType: 'file',
      subjectId: fileId,
      expertId: owner.role === 'expert' ? owner.id : undefined,
      payload: { fileId, purpose },
    });
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);
  return { url, expiresInSeconds: VIEW_TTL_SECONDS };
}

async function lockFileUsers(tx: Tx, ids: string[], actor: User) {
  const locked = await tx
    .select({ id: users.id, role: users.role, status: users.status })
    .from(users)
    .where(inArray(users.id, ids))
    .orderBy(asc(users.id))
    .for('update');
  const current = locked.find(({ id }) => id === actor.id);
  if (current?.status !== 'active' || current.role !== actor.role) {
    throw fileNotFound();
  }
  return locked;
}
