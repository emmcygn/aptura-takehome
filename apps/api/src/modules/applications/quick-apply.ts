import {
  applications,
  assessmentClock,
  expertProfiles,
  files,
  identityVerifications,
  jobs,
  jobSteps,
  newId,
  projects,
  users,
  type ApplicationStatus,
} from '@aptura/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { readOnboardingProof } from '../../core/pipeline/onboarding-status.js';
import { readListingDetails } from '../../core/pipeline/listing.js';
import { readIdentityProof } from '../../core/pipeline/proof.js';
import type { RateLimit } from '../../core/rate-limit.js';
import { advanceApplication, changeStatus, lockApplications, readSteps } from './advance.js';
import { events } from './events.js';
import { checkCanApply, checkOpen, insertDraft, lockListing, notFound, run } from './submission.js';

type Deps = Pick<Context, 'db' | 'env' | 'deadline'>;

const QUICK_APPLY_LIMIT: RateLimit = {
  name: 'applications.quick_apply',
  limit: 30,
  windowSeconds: 15 * 60,
};

export type QuickApplyReason =
  | 'no_cv'
  | 'details_incomplete'
  | 'identity_required'
  | 'already_applied'
  | 'job_closed'
  | 'job_paused'
  | 'account_blocked';

export type QuickApplyStatus =
  { available: true; reason: null } | { available: false; reason: QuickApplyReason };

const unavailable = (reason: QuickApplyReason): QuickApplyStatus => ({ available: false, reason });

/** A private, read-only hint. The mutation repeats every check under locks. */
export async function readQuickApplyStatus(
  ctx: Pick<Context, 'db'>,
  expertId: string,
  jobId: string,
): Promise<QuickApplyStatus> {
  return ctx.db.transaction(
    async (tx) => {
      const [listing] = await tx
        .select({
          status: jobs.status,
          projectStatus: projects.status,
        })
        .from(jobs)
        .leftJoin(projects, eq(projects.id, jobs.projectId))
        .where(eq(jobs.id, jobId));
      if (listing === undefined) throw notFound();
      if (
        listing.status !== 'published' ||
        listing.projectStatus === 'completed' ||
        listing.projectStatus === 'archived'
      ) {
        return unavailable('job_closed');
      }
      if (listing.projectStatus !== null && listing.projectStatus !== 'active') {
        return unavailable('job_paused');
      }

      const [existing] = await tx
        .select({ status: applications.status })
        .from(applications)
        .where(and(eq(applications.expertId, expertId), eq(applications.jobId, jobId)));
      if (existing !== undefined && existing.status !== 'draft')
        return unavailable('already_applied');

      const [account] = await tx
        .select({ status: users.status, poolStatus: expertProfiles.poolStatus })
        .from(users)
        .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
        .where(eq(users.id, expertId));
      if (account?.status !== 'active' || account.poolStatus === 'blocked') {
        return unavailable('account_blocked');
      }
      // The same rule as the guided setup (`onboarding.status`): a CV and the setup details.
      const proof = await readOnboardingProof(tx, expertId);
      if (proof.cvFileId === null) return unavailable('no_cv');
      if (!proof.detailsComplete) return unavailable('details_incomplete');
      if ((await readIdentityProof(tx, expertId)) === null) return unavailable('identity_required');
      return { available: true, reason: null };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

const refused = (reason: string, message: string) =>
  new AppError({ code: 'PRECONDITION_FAILED', reason, message });

/** Creates or reuses a draft and submits the saved profile in one transaction. */
export function quickApply(
  ctx: Deps,
  expertId: string,
  { jobId, revision }: { jobId: string; revision: number },
): Promise<{ applicationId: string; status: ApplicationStatus }> {
  return run(ctx, expertId, QUICK_APPLY_LIMIT, async (tx) => {
    const listing = await lockListing(tx, jobId);
    await checkCanApply(tx, expertId);
    checkOpen(listing);
    if ((await readListingDetails(tx, jobId)).revision !== revision) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'job_changed',
        message: 'This job has changed. Review the new details, then apply again.',
      });
    }

    const jobStepRows = await tx
      .select({ id: jobSteps.id })
      .from(jobSteps)
      .where(eq(jobSteps.jobId, jobId))
      .orderBy(asc(jobSteps.id))
      .for('share');
    await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('key share');

    const [found] = await tx
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.expertId, expertId), eq(applications.jobId, jobId)));
    if (found !== undefined) await lockApplications(tx, expertId, [found.id]);
    const [existing] = await tx
      .select()
      .from(applications)
      .where(and(eq(applications.expertId, expertId), eq(applications.jobId, jobId)));
    if (existing !== undefined && existing.status !== 'draft') {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'already_applied',
        message: 'You have already applied to this job.',
      });
    }

    const { cvFileId, detailsComplete } = await readOnboardingProof(tx, expertId);
    const [cv] =
      cvFileId === null
        ? []
        : await tx
            .select({ id: files.id })
            .from(files)
            .where(and(eq(files.id, cvFileId), isNull(files.deletedAt)))
            .for('share');
    if (cv === undefined || !detailsComplete) {
      throw refused('steps_unfinished', 'Add your CV and complete your details, then apply.');
    }
    await tx
      .select({ id: identityVerifications.id })
      .from(identityVerifications)
      .where(eq(identityVerifications.expertId, expertId))
      .orderBy(asc(identityVerifications.id))
      .for('share');
    if ((await readIdentityProof(tx, expertId)) === null) {
      throw refused(
        'identity_required',
        'Complete identity verification before applying this way.',
      );
    }

    let application = existing;
    if (application === undefined) {
      const applicationId = newId();
      await insertDraft(
        tx,
        { id: applicationId, expertId, jobId },
        jobStepRows.map(({ id }) => id),
      );
      await advanceApplication(tx, { expertId, applicationId, creating: true });
      const carriedSteps = (await readSteps(tx, applicationId)).filter(
        ({ step }) => step.status === 'passed',
      ).length;
      await recordModuleEvent(tx, events, {
        actor: { id: expertId, role: 'expert' },
        expertId,
        type: 'application.created',
        subjectType: 'application',
        subjectId: applicationId,
        payload: { jobId, carriedSteps },
      });
      const [created] = await tx
        .select()
        .from(applications)
        .where(eq(applications.id, applicationId));
      if (created === undefined) throw new Error('Quick apply did not create its application');
      application = created;
    }

    await advanceApplication(tx, { expertId, applicationId: application.id });
    await changeStatus(tx, application, 'submitted', {
      submittedAt: await assessmentClock(tx),
      cvFileId: cv.id,
    });
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'application.submitted',
      subjectType: 'application',
      subjectId: application.id,
      payload: { jobId, fileId: cv.id, revision, oneClick: true },
    });
    const status = await advanceApplication(tx, { expertId, applicationId: application.id });
    return { applicationId: application.id, status };
  });
}
