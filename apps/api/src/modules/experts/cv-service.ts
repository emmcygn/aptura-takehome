import { demoAllowed } from '../../core/demo.js';
import {
  expertCvAttachments,
  expertProfiles,
  files,
  getApplicationCv,
  listApplicationCvs,
  lockUserRows,
  users,
  type Db,
} from '@aptura/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { checkUploadBytes } from '../../core/files/check-upload.js';
import { lockFileUsers, recordCheckedUpload } from '../../core/files/service.js';
import type { AttachCvResult, CvContracts, CvIntake } from '../../contracts/cv.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { enqueueInTx } from '../../core/jobs/outbox.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';

const substituteIntake: CvIntake = {
  async accept(tx, input) {
    await enqueueInTx(tx, 'profile.parse', input, { dedupeKey: `profile.parse:${input.fileId}` });
    return { parseId: null };
  },
};

export function createCvContracts(intake: CvIntake = substituteIntake): CvContracts {
  return {
    getApplicationCv,
    listApplicationCvs,
    attachCv: (db, input) => attachCv(db, input, intake),
  };
}

async function attachCv(
  db: Db,
  { expertId, fileId }: { expertId: string; fileId: string },
  intake: CvIntake,
  requireCurrent = false,
): Promise<AttachCvResult> {
  return retryableTransaction(db, async (tx): Promise<AttachCvResult> => {
    const locked = await lockUserRows(tx, [expertId], []);
    const owner = locked.get(expertId.toLowerCase());
    if (owner?.role !== 'expert') return { status: 'refused', reason: 'not_found' };
    const [account] = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, expertId));
    if (owner.anonymizedAt !== null || account?.status !== 'active') {
      return { status: 'refused', reason: 'account_blocked' };
    }
    const [profile] = await tx
      .select({ cvFileId: expertProfiles.cvFileId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('no key update');
    if (profile === undefined) return { status: 'refused', reason: 'not_found' };
    const [file] = await tx
      .select({ id: files.id, checkedAt: files.checkedAt })
      .from(files)
      .where(
        and(
          eq(files.id, fileId),
          eq(files.ownerUserId, expertId),
          eq(files.kind, 'cv'),
          isNull(files.deletedAt),
        ),
      )
      .for('share');
    if (file === undefined) return { status: 'refused', reason: 'not_found' };
    if (file.checkedAt === null) return { status: 'refused', reason: 'file_not_ready' };

    const edge = and(
      eq(expertCvAttachments.expertId, expertId),
      eq(expertCvAttachments.fileId, file.id),
    );
    const [previous] = await tx
      .select({ fileId: expertCvAttachments.fileId })
      .from(expertCvAttachments)
      .where(edge);
    const isCurrent = profile.cvFileId === file.id;
    if (!isCurrent && (previous !== undefined || requireCurrent))
      return { status: 'refused', reason: 'cv_older_file' };

    if (previous === undefined) {
      await tx
        .insert(expertCvAttachments)
        .values({ expertId, fileId: file.id, firstAttachedAt: sql`clock_timestamp()` });
      if (!isCurrent) {
        await tx
          .update(expertProfiles)
          .set({ cvFileId: file.id })
          .where(eq(expertProfiles.userId, expertId));
      }
      await recordModuleEvent(tx, events, {
        actor: { id: expertId, role: 'expert' },
        expertId,
        type: 'expert.cv_attached',
        subjectType: 'expert_profile',
        subjectId: expertId,
        payload: { fileId: file.id },
      });
    }
    // The substitute only queues on first attachment. Real intake is
    // repeat-safe and can return an existing parse ID on a retry.
    const { parseId } =
      previous !== undefined && intake === substituteIntake
        ? { parseId: null }
        : await intake.accept(tx, { expertId, fileId: file.id });
    return {
      status: previous === undefined ? 'attached' : 'already_attached',
      fileId: file.id,
      parseId,
    };
  });
}

export const cvContracts = createCvContracts();

/** Reset supplies synthetic bytes after their seed transaction commits. */
export async function materializeDemoCv(
  ctx: Pick<Context, 'db' | 'env'> & { ports: Pick<Context['ports'], 'blob'> },
  input: { fileId: string; bytes: Uint8Array; contentType: string },
): Promise<void> {
  if (!demoAllowed(ctx.env)) throw new Error('Demo CVs are disabled in production');
  const [file] = await ctx.db
    .select({
      ownerId: files.ownerUserId,
      storageKey: files.storageKey,
      checkedAt: files.checkedAt,
      sizeBytes: files.sizeBytes,
      contentType: files.contentType,
    })
    .from(files)
    .where(and(eq(files.id, input.fileId), eq(files.kind, 'cv'), isNull(files.deletedAt)));
  if (
    file === undefined ||
    !/^cv\/demo\/reset-\d+\.txt$/.test(file.storageKey) ||
    file.contentType !== input.contentType ||
    !checkUploadBytes(input.bytes, input.contentType, file.sizeBytes)
  ) {
    throw new Error('Demo CV contents do not match their reservation');
  }
  const owner = { id: file.ownerId, role: 'expert' } as const;
  if (file.checkedAt === null) {
    try {
      await ctx.ports.blob.put(
        file.storageKey,
        input.bytes,
        input.contentType,
        AbortSignal.timeout(20_000),
      );
    } catch {
      throw new Error('Demo CV storage is temporarily unavailable');
    }
    await retryableTransaction(ctx.db, async (tx) => {
      await lockFileUsers(tx, owner, owner);
      const [published] = await tx
        .update(files)
        .set({ uploadedAt: sql`clock_timestamp()`, checkedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(files.id, input.fileId),
            eq(files.ownerUserId, owner.id),
            eq(files.storageKey, file.storageKey),
            isNull(files.checkedAt),
            isNull(files.deletedAt),
          ),
        )
        .returning({ id: files.id });
      if (published !== undefined) {
        await recordCheckedUpload(tx, owner, { ...published, kind: 'cv' });
      }
    });
  }
  const result = await attachCv(
    ctx.db,
    { expertId: owner.id, fileId: input.fileId },
    substituteIntake,
    true,
  );
  if (result.status === 'refused' && result.reason !== 'cv_older_file') {
    throw new Error('Demo CV attachment could not be completed');
  }
}
