import { expertProfiles, files, lockExpertForPersonalData, users, type Tx } from '@aptura/db';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';

export async function lockParseOwner(tx: Tx, expertId: string): Promise<boolean> {
  await lockExpertForPersonalData(tx, expertId);
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, expertId), eq(users.status, 'active')));
  return owner !== undefined;
}

/** Called under the expert lock. Save parser-owned fields for the exact attached CV. */
export async function writeParsedProfile(
  tx: Tx,
  cv: { expertId: string; fileId: string; parsedCv: Record<string, unknown> },
): Promise<boolean> {
  const [profile] = await tx
    .select({ userId: expertProfiles.userId })
    .from(expertProfiles)
    .where(and(eq(expertProfiles.userId, cv.expertId), eq(expertProfiles.cvFileId, cv.fileId)))
    .for('update');
  if (profile === undefined) return false;
  const [file] = await tx
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.id, cv.fileId),
        eq(files.ownerUserId, profile.userId),
        eq(files.kind, 'cv'),
        isNotNull(files.uploadedAt),
        isNull(files.deletedAt),
      ),
    )
    .for('share');
  if (file === undefined) return false;

  await tx
    .update(expertProfiles)
    .set({ parsedCv: cv.parsedCv, parsedCvAt: sql`now()` })
    .where(eq(expertProfiles.userId, profile.userId));
  return true;
}
