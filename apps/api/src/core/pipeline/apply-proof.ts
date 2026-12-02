import { expertProfiles, files, type Tx } from '@aptura/db';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { detailsInputSchema, requiredDetailsSchema, type DetailsInput } from '../expert-details.js';

type StoredProfile = typeof expertProfiles.$inferSelect;

/**
 * True only when these are exactly the details saved now. `shown` must already have been
 * through `detailsInputSchema`, which saving also uses. The saved values go through it too,
 * so older data is compared the same way. If they are not valid, the answer is false.
 *
 * The caller must hold the expert's `users` row `FOR NO KEY UPDATE` or stronger. Every live
 * save locks that row first, so these values can't change before the caller writes.
 */
export async function isShowingSavedDetails(
  tx: Tx,
  expertId: string,
  shown: DetailsInput,
): Promise<boolean> {
  const [row] = await tx
    .select({
      legalName: expertProfiles.legalName,
      phone: expertProfiles.phone,
      countryCode: expertProfiles.countryCode,
      timezone: expertProfiles.timezone,
      linkedinUrl: expertProfiles.linkedinUrl,
      weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
      minor: expertProfiles.hourlyRateMinor,
      currency: expertProfiles.rateCurrency,
    })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  if (row === undefined) return false;
  const { minor, currency, ...details } = row;
  const saved = detailsInputSchema.safeParse({
    ...details,
    hourlyRate: minor === null && currency === null ? null : { minor, currency },
  });
  return saved.success && isDeepStrictEqual(saved.data, shown);
}

/** True when every field an expert must give is saved, valid, and the first save was recorded. */
export function storedDetailsComplete(
  profile: Pick<
    StoredProfile,
    | 'legalName'
    | 'phone'
    | 'countryCode'
    | 'timezone'
    | 'weeklyHoursAvailable'
    | 'detailsCompletedAt'
  >,
): boolean {
  return (
    profile.detailsCompletedAt !== null &&
    requiredDetailsSchema.safeParse({
      legalName: profile.legalName,
      phone: profile.phone,
      countryCode: profile.countryCode,
      timezone: profile.timezone,
      weeklyHoursAvailable: profile.weeklyHoursAvailable,
    }).success
  );
}

/**
 * What an application needs from the expert's profile: the current CV and whether the
 * personal details are complete. It reads one consistent snapshot and takes no locks.
 *
 * The caller must already hold, in the order in `docs/data-model.md` ("Lock order"):
 * the expert's `users` row (`FOR NO KEY UPDATE` or stronger), then the expert's
 * `expert_profiles` row (`FOR KEY SHARE` or stronger), then, if it saves the returned CV
 * as evidence, that `files` row `FOR SHARE`. Without those locks the answer can change
 * before the caller writes.
 *
 * `cvFileId` is null unless the current CV belongs to this expert, is confirmed, is not
 * deleted, and is a CV.
 */
export async function readApplyProof(
  tx: Tx,
  expertId: string,
): Promise<{ cvFileId: string | null; detailsComplete: boolean }> {
  const [row] = await tx
    .select({
      legalName: expertProfiles.legalName,
      phone: expertProfiles.phone,
      countryCode: expertProfiles.countryCode,
      timezone: expertProfiles.timezone,
      weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
      detailsCompletedAt: expertProfiles.detailsCompletedAt,
      cvFileId: files.id,
    })
    .from(expertProfiles)
    .leftJoin(
      files,
      and(
        eq(files.id, expertProfiles.cvFileId),
        eq(files.ownerUserId, expertProfiles.userId),
        eq(files.kind, 'cv'),
        isNotNull(files.checkedAt),
        isNull(files.deletedAt),
      ),
    )
    .where(eq(expertProfiles.userId, expertId));
  if (row === undefined) return { cvFileId: null, detailsComplete: false };
  return { cvFileId: row.cvFileId, detailsComplete: storedDetailsComplete(row) };
}
