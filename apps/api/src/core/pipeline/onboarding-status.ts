import { expertProfiles, type Db, type Tx } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { readApplyProof, storedDetailsComplete } from './apply-proof.js';

/**
 * The one rule for "this expert has finished setting up": a checked CV, plus the details the
 * rest of the journey needs. The guided setup at `/welcome`, the Home banner and one-click apply
 * all use it, so none of them can disagree.
 *
 * The details are the apply details (`storedDetailsComplete`: legal name, phone, country, time
 * zone, weekly hours) plus a headline and at least one field (domain).
 */
export function onboardingDetailsComplete(
  profile: Parameters<typeof storedDetailsComplete>[0] & {
    headline: string | null;
    domains: readonly string[];
  },
): boolean {
  return (
    storedDetailsComplete(profile) &&
    (profile.headline ?? '').trim().length > 0 &&
    profile.domains.length > 0
  );
}

/**
 * The CV and setup details for one expert, read in the caller's transaction. Same lock rules as
 * `readApplyProof`: a write that depends on the answer must hold the expert's `users` row and
 * their `expert_profiles` row first.
 */
export async function readOnboardingProof(
  tx: Tx,
  expertId: string,
): Promise<{ cvFileId: string | null; detailsComplete: boolean }> {
  const { cvFileId } = await readApplyProof(tx, expertId);
  const [row] = await tx
    .select({
      legalName: expertProfiles.legalName,
      phone: expertProfiles.phone,
      countryCode: expertProfiles.countryCode,
      timezone: expertProfiles.timezone,
      weeklyHoursAvailable: expertProfiles.weeklyHoursAvailable,
      detailsCompletedAt: expertProfiles.detailsCompletedAt,
      headline: expertProfiles.headline,
      domains: expertProfiles.domains,
    })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId));
  return { cvFileId, detailsComplete: row !== undefined && onboardingDetailsComplete(row) };
}

export type OnboardingStep = 'cv' | 'details';

export interface OnboardingStatus {
  cv: boolean;
  details: boolean;
  /** Both done: no redirect, no banner, one-click apply may go ahead. */
  complete: boolean;
  /** 0, 1 or 2 of the two setup steps. */
  done: number;
  /** Where `/welcome` should resume, or null when finished. */
  nextStep: OnboardingStep | null;
}

/** What `onboarding.status` returns. One consistent snapshot, no locks. */
export function readOnboardingStatus(db: Db, expertId: string): Promise<OnboardingStatus> {
  return db.transaction(
    async (tx) => {
      const proof = await readOnboardingProof(tx, expertId);
      const cv = proof.cvFileId !== null;
      const details = proof.detailsComplete;
      return {
        cv,
        details,
        complete: cv && details,
        done: Number(cv) + Number(details),
        nextStep: !cv ? 'cv' : !details ? 'details' : null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
