import {
  applications,
  contracts,
  ExpertErasedError,
  expertCvAttachments,
  expertProfiles,
  files,
  getApplicationCv,
  lockExpertsForPersonalData,
  lockUserRows,
  newId,
  uploadObjects,
  users,
  type File,
  type Tx,
  type UserRole,
} from '@aptura/db';
import { assertUploadAllowed, BlobPutRejectedError, UPLOAD_TTL_SECONDS } from '@aptura/ports';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { rethrowDatabaseError } from '../errors/database-connection.js';
import type { FileViewPurpose } from '../core-events.js';
import { AppError } from '../errors/app-error.js';
import { checkRequestDeadline } from '../http/deadline.js';
import { recordEvent } from '../events/record-event.js';
import { consumeRateLimit, type RateLimit } from '../rate-limit.js';
import { retryableTransaction } from '../transaction.js';
import { verifyUploadInWorker } from './verify-upload.js';

export const UPLOAD_PURPOSES = ['cv', 'video', 'document'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

/**
 * Generic uploads reserve CVs and supporting documents. Video needs an assessment-scoped grant.
 */
const PURPOSES_BY_ROLE: Record<UserRole, readonly UploadPurpose[]> = {
  expert: ['cv', 'document'],
  ops: ['document'],
};

const UPLOAD_REQUEST_LIMIT: RateLimit = {
  name: 'files.request_upload',
  limit: 30,
  windowSeconds: 15 * 60,
};

const CONFIRM_LIMITS = {
  actor: { name: 'files.confirm_upload.actor', limit: 60, windowSeconds: 15 * 60 },
  file: { name: 'files.confirm_upload.file', limit: 10, windowSeconds: 15 * 60 },
} satisfies Record<string, RateLimit>;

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
    key: `staging/${input.purpose}/${user.id}/${fileId}`,
    contentType: input.contentType,
    maxBytes: input.bytes,
  };
  assertUploadAllowed(upload);
  await consumeRateLimit(ctx, UPLOAD_REQUEST_LIMIT, [user.id]);
  const presigned = await ctx.ports.blob.presignUpload(upload);
  const signerExpiry = new Date(Date.now() + UPLOAD_TTL_SECONDS * 1000);
  checkRequestDeadline(ctx.deadline);

  await retryableTransaction(ctx.db, async (tx) => {
    await lockFileUsers(tx, user, user);
    await checkExpertCaller(tx, user);
    await tx.insert(files).values({
      id: fileId,
      ownerUserId: user.id,
      kind: input.purpose,
      storageKey: upload.key,
      contentType: input.contentType,
      sizeBytes: input.bytes,
    });
    await tx.insert(uploadObjects).values({
      storageKey: upload.key,
      fileId,
      kind: 'staging',
      // Observed after signing, so this is at least the full grant lifetime.
      nextCleanupAt: sql`greatest(
        clock_timestamp() + make_interval(secs => ${UPLOAD_TTL_SECONDS}),
        ${signerExpiry.toISOString()}::timestamptz
      )`,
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

const uploadMismatch = () =>
  new AppError({
    code: 'PRECONDITION_FAILED',
    reason: 'upload_mismatch',
    message: 'The uploaded file could not be verified. Please upload it again.',
  });

const uploadUnavailable = () =>
  new AppError({
    code: 'SERVICE_UNAVAILABLE',
    reason: 'upload_unavailable',
    message: 'File confirmation is temporarily unavailable. Please try again.',
  });

async function storageOperation<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  checkRequestDeadline(signal);
  try {
    return await work();
  } catch {
    checkRequestDeadline(signal);
    throw uploadUnavailable();
  }
}

/** Reserve a fresh key for each attempt. A retry can never overwrite an earlier copy. */
export async function confirmUpload(
  ctx: Pick<Context, 'db' | 'env' | 'deadline'> & { ports: Pick<Context['ports'], 'blob'> },
  user: User,
  fileId: string,
): Promise<void> {
  const blob = ctx.ports.blob;
  const signal = AbortSignal.any([
    AbortSignal.timeout(20_000),
    ...(ctx.deadline ? [ctx.deadline] : []),
  ]);
  const candidateId = newId();

  const reserved = await retryableTransaction(ctx.db, async (tx) => {
    await lockFileUsers(tx, user, user);
    await checkExpertCaller(tx, user);
    const file = await lockOwnedUpload(tx, user, fileId, 'share');
    if (file.checkedAt !== null) return null;
    if (file.uploadedAt !== null) throw uploadMismatch();

    const [grant] = await tx
      .select({ key: uploadObjects.storageKey })
      .from(uploadObjects)
      .where(
        and(
          eq(uploadObjects.fileId, file.id),
          eq(uploadObjects.storageKey, file.storageKey),
          eq(uploadObjects.kind, 'staging'),
          eq(uploadObjects.storageKey, `staging/${file.kind}/${user.id}/${file.id}`),
          isNull(uploadObjects.cleanupToken),
        ),
      );
    if (grant === undefined) throw uploadMismatch();

    const deps = { db: tx, env: ctx.env };
    await consumeRateLimit(deps, CONFIRM_LIMITS.actor, [user.id]);
    await consumeRateLimit(deps, CONFIRM_LIMITS.file, [user.id, fileId]);
    const candidate = `${file.kind}/final/${candidateId}`;
    await tx.insert(uploadObjects).values({
      storageKey: candidate,
      fileId,
      kind: 'candidate',
      nextCleanupAt: sql`clock_timestamp() + interval '2 minutes'`,
    });
    checkRequestDeadline(signal);
    return { file, candidate };
  }).catch(rethrowDatabaseError);
  if (reserved === null) return;

  const { file, candidate } = reserved;
  // Recheck the stored declaration before the download. Only the downloaded
  // snapshot is inspected and sent to the server-owned key.
  const recheck = () =>
    retryableTransaction(ctx.db, (tx) => lockUploadSnapshot(tx, user, file, 'share')).catch(
      rethrowDatabaseError,
    );
  let body: Uint8Array;
  try {
    body = await readUpload(blob, file, signal);
  } catch (error) {
    // Storage results belong to the original grant. Reauthorize before
    // exposing them, including errors, after I/O has released the user lock.
    if ((await recheck()).checkedAt !== null) return;
    throw error;
  }
  const shouldCopy = await retryableTransaction(ctx.db, async (tx) => {
    const current = await lockUploadSnapshot(tx, user, file, 'share');
    if (current.checkedAt !== null) return false;
    const [armed] = await tx
      .update(uploadObjects)
      .set({ writeStartedAt: sql`clock_timestamp()` })
      .where(liveCandidate(candidate, fileId))
      .returning({ key: uploadObjects.storageKey });
    if (armed === undefined) throw uploadUnavailable();
    checkRequestDeadline(signal);
    return true;
  }).catch(rethrowDatabaseError);
  if (!shouldCopy) return;
  try {
    if (signal.aborted) throw new BlobPutRejectedError();
    await blob.put(candidate, body, file.contentType, signal);
  } catch (error) {
    if (error instanceof BlobPutRejectedError) await markWriteSettled(ctx, candidate);
    if ((await recheck()).checkedAt !== null) return;
    checkRequestDeadline(signal);
    throw uploadUnavailable();
  }
  await markWriteSettled(ctx, candidate);

  await retryableTransaction(ctx.db, async (tx) => {
    await publishCheckedUpload(tx, user, file, candidate, body.byteLength);
    checkRequestDeadline(signal);
  }).catch(rethrowDatabaseError);
}

async function readUpload(
  blob: Context['ports']['blob'],
  file: File,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const limit = assertUploadAllowed({
    key: file.storageKey,
    contentType: file.contentType,
    maxBytes: file.sizeBytes,
  });
  const stored = await storageOperation(() => blob.head(file.storageKey, signal), signal);
  if (stored === undefined)
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'upload_missing',
      message: 'The file has not been uploaded yet.',
    });
  if (stored.sizeBytes !== file.sizeBytes || stored.contentType !== file.contentType)
    throw uploadMismatch();
  const body = await storageOperation(
    () => blob.get(file.storageKey, { maxBytes: Math.min(file.sizeBytes, limit.maxBytes), signal }),
    signal,
  );
  const result = await storageOperation(
    () => verifyUploadInWorker(body, file.contentType, file.sizeBytes, signal),
    signal,
  );
  if (result === 'encrypted_pdf')
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'upload_pdf_encrypted',
      message: 'This PDF is password-protected. Upload a copy without a password.',
    });
  if (result === 'invalid') throw uploadMismatch();
  return body;
}

async function markWriteSettled(ctx: Pick<Context, 'db'>, key: string): Promise<void> {
  await ctx.db
    .update(uploadObjects)
    .set({
      writeSettledAt: sql`clock_timestamp()`,
      nextCleanupAt: sql`CASE WHEN ${uploadObjects.cleanupToken} IS NOT NULL AND ${uploadObjects.nextCleanupAt} IS NULL
        THEN clock_timestamp() ELSE ${uploadObjects.nextCleanupAt} END`,
    })
    .where(and(eq(uploadObjects.storageKey, key), isNull(uploadObjects.writeSettledAt)))
    .catch(rethrowDatabaseError);
}

async function publishCheckedUpload(
  tx: Tx,
  user: User,
  file: File,
  candidate: string,
  sizeBytes: number,
) {
  const current = await lockUploadSnapshot(tx, user, file, 'update');
  if (current.checkedAt !== null) return;

  const [reservedKey] = await tx
    .update(uploadObjects)
    .set({ nextCleanupAt: null })
    .where(and(liveCandidate(candidate, file.id), isNotNull(uploadObjects.writeStartedAt)))
    .returning({ key: uploadObjects.storageKey });
  if (reservedKey === undefined) throw uploadUnavailable();

  await tx
    .update(files)
    .set({
      storageKey: reservedKey.key,
      sizeBytes,
      uploadedAt: sql`clock_timestamp()`,
      checkedAt: sql`clock_timestamp()`,
    })
    .where(eq(files.id, file.id));
  await recordCheckedUpload(tx, user, file);
}

export async function recordCheckedUpload(tx: Tx, user: User, file: Pick<File, 'id' | 'kind'>) {
  await recordEvent(tx, {
    actor: user,
    type: 'file.uploaded',
    subjectType: 'file',
    subjectId: file.id,
    expertId: expertIdOf(user),
    payload: { kind: file.kind },
  });
}

function liveCandidate(key: string, fileId: string) {
  return and(
    eq(uploadObjects.storageKey, key),
    eq(uploadObjects.fileId, fileId),
    isNull(uploadObjects.cleanupToken),
    gt(uploadObjects.nextCleanupAt, sql`clock_timestamp()`),
  );
}

async function lockUploadSnapshot(tx: Tx, user: User, snapshot: File, lock: 'share' | 'update') {
  await lockFileUsers(tx, user, user);
  await checkExpertCaller(tx, user);
  const current = await lockOwnedUpload(tx, user, snapshot.id, lock);
  if (
    current.checkedAt === null &&
    (current.storageKey !== snapshot.storageKey ||
      current.contentType !== snapshot.contentType ||
      current.sizeBytes !== snapshot.sizeBytes ||
      current.uploadedAt !== null)
  )
    throw uploadMismatch();
  return current;
}

async function lockOwnedUpload(
  tx: Tx,
  user: User,
  fileId: string,
  lock: 'share' | 'update',
): Promise<File> {
  const [file] = await tx
    .select()
    .from(files)
    .where(and(eq(files.id, fileId), eq(files.ownerUserId, user.id), isNull(files.deletedAt)))
    .for(lock);
  if (
    file === undefined ||
    (file.kind !== 'cv' && file.kind !== 'document') ||
    !PURPOSES_BY_ROLE[user.role].includes(file.kind)
  ) {
    throw fileNotFound();
  }
  return file;
}

type ViewScope =
  | { kind: 'document' }
  | { kind: 'cv' }
  | { kind: 'cv'; applicationId: string }
  | { kind: 'contract'; contractId: string };

/** Generic links are limited to checked supporting documents. */
export function createViewUrl(ctx: Context, user: User, fileId: string, purpose: FileViewPurpose) {
  const expected = user.role === 'expert' ? 'self_service' : 'document_review';
  if (purpose !== expected) throw fileNotFound();
  return issueView(ctx, user, fileId, { kind: 'document' }, expected);
}

export function viewCvOriginal(ctx: Context, user: User, fileId: string) {
  return issueView(
    ctx,
    user,
    fileId,
    { kind: 'cv' },
    user.role === 'expert' ? 'self_service' : 'cv_original',
  );
}

export async function viewApplicationCv(ctx: Context, user: User, applicationId: string) {
  if (user.role !== 'ops') throw fileNotFound();
  const cv = await getApplicationCv(ctx.db, applicationId);
  if (cv?.state !== 'available') throw fileNotFound();
  return issueView(ctx, user, cv.fileId, { kind: 'cv', applicationId }, 'application_review');
}

export async function viewContractPdf(ctx: Context, user: User, contractId: string) {
  const [contract] = await ctx.db
    .select({ fileId: contracts.signedFileId, expertId: contracts.expertId })
    .from(contracts)
    .where(and(eq(contracts.id, contractId), isNotNull(contracts.signedAt)));
  if (contract?.fileId == null || (user.role === 'expert' && contract.expertId !== user.id))
    throw fileNotFound();
  return issueView(
    ctx,
    user,
    contract.fileId,
    { kind: 'contract', contractId },
    user.role === 'expert' ? 'self_service' : 'contract_review',
  );
}

/** Where signed contract PDFs are saved. Each signature gets a new key. */
export const SIGNED_CONTRACT_KEY = /^document\/contracts\/[A-Za-z0-9-]{1,100}\.pdf$/;

/**
 * Saves the file row for a signed contract PDF and returns its ID. The e-sign
 * provider has already stored the bytes, and the caller has checked them. Runs
 * in the caller's transaction, which holds the expert and saves the signature
 * in the same commit, so the row never exists without its contract.
 */
export async function saveSignedContractFile(
  tx: Tx,
  input: {
    ownerUserId: string;
    storageKey: string;
    sizeBytes: number;
    sha256: string;
    uploadedAt: Date;
  },
): Promise<string> {
  if (
    !SIGNED_CONTRACT_KEY.test(input.storageKey) ||
    !Number.isSafeInteger(input.sizeBytes) ||
    input.sizeBytes < 1 ||
    !/^[0-9a-f]{64}$/.test(input.sha256)
  ) {
    throw new Error('The signed contract PDF does not match what was checked');
  }
  const id = newId();
  await tx.insert(files).values({
    id,
    ownerUserId: input.ownerUserId,
    kind: 'contract',
    storageKey: input.storageKey,
    contentType: 'application/pdf',
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    uploadedAt: input.uploadedAt,
  });
  return id;
}

async function authorizeView(db: Context['db'] | Tx, user: User, file: File, scope: ViewScope) {
  if (
    (scope.kind !== 'contract' && file.kind !== scope.kind) ||
    file.deletedAt !== null ||
    file.uploadedAt === null ||
    (user.role === 'expert' && user.id !== file.ownerUserId)
  )
    throw fileNotFound();
  if (scope.kind !== 'contract') {
    if (file.checkedAt === null) throw fileNotFound();
    const [signed] = await db
      .select({ id: contracts.id })
      .from(contracts)
      .where(and(eq(contracts.signedFileId, file.id), isNotNull(contracts.signedAt)))
      .limit(1);
    if (signed !== undefined) throw fileNotFound();
  }

  if (scope.kind === 'contract') {
    const [contract] = await db
      .select({ id: contracts.id })
      .from(contracts)
      .where(
        and(
          eq(contracts.id, scope.contractId),
          eq(contracts.expertId, file.ownerUserId),
          eq(contracts.signedFileId, file.id),
          isNotNull(contracts.signedAt),
          isNull(contracts.holdReleasedAt),
          sql`${contracts.signedSha256} IS NOT DISTINCT FROM ${file.sha256}::text`,
        ),
      );
    if (contract === undefined || file.contentType !== 'application/pdf') throw fileNotFound();
  } else if ('applicationId' in scope) {
    const [application] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.id, scope.applicationId),
          eq(applications.cvFileId, file.id),
          eq(applications.expertId, file.ownerUserId),
        ),
      );
    if (application === undefined || user.role !== 'ops') throw fileNotFound();
  } else if (scope.kind === 'cv' && user.role === 'ops') {
    const [attached] = await db
      .select({ id: expertCvAttachments.fileId })
      .from(expertCvAttachments)
      .where(
        and(
          eq(expertCvAttachments.fileId, file.id),
          eq(expertCvAttachments.expertId, file.ownerUserId),
        ),
      );
    if (attached === undefined) throw fileNotFound();
  }
}

async function issueView(
  ctx: Context,
  user: User,
  fileId: string,
  scope: ViewScope,
  purpose: FileViewPurpose,
): Promise<{ url: string; expiresInSeconds: number }> {
  const [initial] = await ctx.db
    .select({ file: files, role: users.role })
    .from(files)
    .innerJoin(users, eq(users.id, files.ownerUserId))
    .where(eq(files.id, fileId));
  if (initial === undefined) throw fileNotFound();
  const { file, role } = initial;
  await authorizeView(ctx.db, user, file, scope);

  await retryableTransaction(ctx.db, async (tx) => {
    const deps = { db: tx, env: ctx.env };
    await consumeRateLimit(deps, VIEW_LIMITS.actor, [user.id]);
    await consumeRateLimit(deps, VIEW_LIMITS.file, [user.id, fileId]);
    checkRequestDeadline(ctx.deadline);
  }).catch(rethrowDatabaseError);

  const signed = await ctx.ports.blob.presignDownload(file.storageKey, VIEW_TTL_SECONDS).then(
    (url) => ({ url }),
    () => null,
  );
  // Reauthorize under the same user locks as erasure before releasing the URL.
  const url = await retryableTransaction(ctx.db, async (tx) => {
    if (scope.kind === 'contract') {
      const people = await lockUserRows(tx, [], [], [user.id, file.ownerUserId]);
      const owner = people.get(file.ownerUserId);
      const [actor] = await tx
        .select({ status: users.status, role: users.role, anonymizedAt: users.anonymizedAt })
        .from(users)
        .where(eq(users.id, user.id));
      if (
        owner?.role !== 'expert' ||
        actor?.status !== 'active' ||
        actor.role !== user.role ||
        actor.anonymizedAt !== null
      )
        throw fileNotFound();
      // Experts also need the same account rule as onboarding's `checkAccount`.
      // `FOR SHARE` stops a block being saved before the link is given out. Ops
      // can still review held contracts, so they keep the weaker reference lock.
      const isExpert = actor.role === 'expert';
      const [profile] = await tx
        .select({ pool: expertProfiles.poolStatus })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, owner.id))
        .for(isExpert ? 'share' : 'key share');
      if (isExpert && (profile === undefined || profile.pool === 'blocked')) throw fileNotFound();
      const [link] = await tx
        .select({ fileId: contracts.signedFileId, releasedAt: contracts.holdReleasedAt })
        .from(contracts)
        .where(and(eq(contracts.id, scope.contractId), eq(contracts.expertId, owner.id)))
        .for('share');
      if (link?.fileId !== fileId || link.releasedAt !== null) throw fileNotFound();
    } else {
      await lockFileUsers(tx, user, { id: file.ownerUserId, role });
      await checkExpertCaller(tx, user);
    }
    const [current] = await tx.select().from(files).where(eq(files.id, fileId)).for('share');
    if (
      current === undefined ||
      current.ownerUserId !== file.ownerUserId ||
      current.storageKey !== file.storageKey
    )
      throw fileNotFound();
    await authorizeView(tx, user, current, scope);
    checkRequestDeadline(ctx.deadline);
    if (signed === null) throw new Error('Download link signing failed');
    await recordEvent(tx, {
      actor: user,
      type: 'file.viewed',
      subjectType: 'file',
      subjectId: fileId,
      expertId: role === 'expert' ? file.ownerUserId : undefined,
      payload: { fileId, purpose },
    });
    checkRequestDeadline(ctx.deadline);
    return signed.url;
  }).catch(rethrowDatabaseError);
  return { url, expiresInSeconds: VIEW_TTL_SECONDS };
}

/**
 * Refuses an expert who can't use their account. It's the same rule as
 * onboarding's `checkAccount`, so paused experts are allowed. It never checks
 * ops, or a file's owner unless they're the caller. Call it after
 * `lockFileUsers`, in the same transaction. That locks the user `FOR UPDATE`,
 * so anything that changes an account must lock the user first. A change to
 * only the profile isn't stopped.
 */
async function checkExpertCaller(tx: Tx, caller: User): Promise<void> {
  if (caller.role !== 'expert') return;
  const [account] = await tx
    .select({ status: users.status, pool: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, caller.id));
  if (account?.status !== 'active' || account.pool === 'blocked') throw fileNotFound();
}

export async function lockFileUsers(tx: Tx, actor: User, owner: User): Promise<void> {
  const participants = [actor, owner];
  const expertIds = [
    ...new Set(participants.filter(({ role }) => role === 'expert').map(({ id }) => id)),
  ];
  const staffOwner = owner.role === 'ops' ? [owner.id] : [];
  const staffActor = actor.role === 'ops' ? [actor.id] : [];
  try {
    await lockExpertsForPersonalData(tx, expertIds, staffOwner, staffActor);
  } catch (error) {
    if (error instanceof ExpertErasedError) throw fileNotFound();
    throw error;
  }
  const [current] = await tx
    .select({ role: users.role, status: users.status })
    .from(users)
    .where(eq(users.id, actor.id));
  if (current?.status !== 'active' || current.role !== actor.role) throw fileNotFound();
  if (owner.role === 'expert') {
    await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, owner.id))
      .for('key share');
  }
}
