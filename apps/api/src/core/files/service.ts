import { files, newId, users, type File, type Tx, type UserRole } from '@aptura/db';
import { assertUploadAllowed } from '@aptura/ports';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../errors/app-error.js';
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
 * type and the exact size, so nothing else can be uploaded with it.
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

  await retryableTransaction(ctx.db, async (tx) => {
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
  });
  return { fileId, ...presigned };
}

/**
 * Marks the caller's own file as uploaded, once the stored object exists with
 * the declared size and type. Safe to call again.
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
  await retryableTransaction(ctx.db, (tx) => markUploaded(tx, user, file));
}

/** Changes nothing if another request confirmed the file first. */
async function markUploaded(tx: Tx, user: User, file: File): Promise<void> {
  const [updated] = await tx
    .update(files)
    .set({ uploadedAt: sql`now()` })
    .where(and(eq(files.id, file.id), isNull(files.uploadedAt), isNull(files.deletedAt)))
    .returning({ id: files.id });
  if (updated === undefined) {
    const [current] = await tx
      .select({ deletedAt: files.deletedAt })
      .from(files)
      .where(eq(files.id, file.id));
    // Deleted while the object was being checked. Deleting a file also removes
    // its object, so there is nothing to clean up here.
    if (current === undefined || current.deletedAt !== null) throw fileNotFound();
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
): Promise<{ url: string; expiresInSeconds: number }> {
  const [file] = await ctx.db
    .select({
      id: files.id,
      kind: files.kind,
      storageKey: files.storageKey,
      uploadedAt: files.uploadedAt,
      ownerId: files.ownerUserId,
      ownerRole: users.role,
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

  const url = await ctx.ports.blob.presignDownload(file.storageKey, VIEW_TTL_SECONDS);
  if (user.role === 'ops') {
    await retryableTransaction(ctx.db, (tx) =>
      recordEvent(tx, {
        actor: user,
        type: 'file.viewed',
        subjectType: 'file',
        subjectId: file.id,
        expertId: file.ownerRole === 'expert' ? file.ownerId : undefined,
        payload: { kind: file.kind },
      }),
    );
  }
  return { url, expiresInSeconds: VIEW_TTL_SECONDS };
}
