import {
  applications,
  applicationSteps,
  assessmentClock,
  expertProfiles,
  files,
  jobs,
  jobSteps,
  lockExpertsForPersonalData,
  newId,
  projects,
  users,
  type ApplicationStatus,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { isShowingSavedDetails, readApplyProof } from '../../core/pipeline/apply-proof.js';
import { readListingDetails } from '../../core/pipeline/listing.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import {
  advanceApplication,
  changeStatus,
  lockApplications,
  readSteps,
  staleState,
} from './advance.js';
import { events } from './events.js';
import type { submitInput } from './schemas.js';

type Deps = Pick<Context, 'db' | 'env' | 'deadline'>;

const limitOf = (name: string): RateLimit => ({ name, limit: 30, windowSeconds: 15 * 60 });
const START_LIMIT = limitOf('applications.start');
const SUBMIT_LIMIT = limitOf('applications.submit');
const WITHDRAW_LIMIT = limitOf('applications.withdraw');

const refused = (reason: string, message: string) =>
  new AppError({ code: 'PRECONDITION_FAILED', reason, message });
const jobClosed = () => refused('job_closed', 'This job is closed to new applications.');

export function notFound() {
  return new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This page is unavailable.',
  });
}

const alreadyApplied = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'already_applied',
    message: 'You have already applied to this job.',
  });

/** Every expert action here runs the same way: counted, retried and stopped if it is too late. */
export async function run<T>(
  ctx: Deps,
  expertId: string,
  limit: RateLimit,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  await consumeRateLimit(ctx, limit, [expertId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    // Reconcile takes this same row first. Holding it before any result is read
    // means a submission can never miss an attempt that is being saved.
    await lockExpertsForPersonalData(tx, [expertId]);
    const result = await work(tx);
    checkRequestDeadline(ctx.deadline);
    return result;
  }).catch(rethrowDatabaseError);
}

/** A paused expert can apply. The caller holds the user row. */
export async function checkCanApply(tx: Tx, expertId: string): Promise<void> {
  const [account] = await tx
    .select({ status: users.status, pool: expertProfiles.poolStatus })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  if (account?.status !== 'active' || account.pool === 'blocked') {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'account_blocked',
      message:
        'Your account cannot apply right now. experts@aptura.example is a demo placeholder and is not monitored.',
    });
  }
}

/**
 * The account can be suspended or deactivated after the session check. The caller
 * holds the user row, so this stays true until commit. It doesn't check the pool,
 * because paused and blocked experts can withdraw.
 */
async function checkActiveAccount(tx: Tx, expertId: string): Promise<void> {
  const [account] = await tx
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, expertId));
  if (account?.status !== 'active') {
    throw new AppError({
      code: 'FORBIDDEN',
      reason: 'account_blocked',
      message:
        'Your account cannot be changed right now. experts@aptura.example is a demo placeholder and is not monitored.',
    });
  }
}

/** Locks the job's project, if it has one, then the job. Both stay as read until commit. */
export async function lockListing(tx: Tx, jobId: string) {
  const [link] = await tx
    .select({ projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.id, jobId));
  if (link === undefined) throw notFound();
  const [project] =
    link.projectId === null
      ? []
      : await tx
          .select({ status: projects.status })
          .from(projects)
          .where(eq(projects.id, link.projectId))
          .for('share');
  const [job] = await tx
    .select({ status: jobs.status, projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .for('share');
  if (job === undefined) throw notFound();
  // The job moved to another project after we read its link, so the wrong one is locked.
  if (job.projectId !== link.projectId) throw staleState();
  return {
    status: job.status,
    projectStatus: job.projectId === null ? null : project?.status,
  };
}

type Listing = Awaited<ReturnType<typeof lockListing>>;

/** A null project status means the job has no project, so nothing can pause it. */
export function checkOpen({ status, projectStatus }: Listing): void {
  if (status !== 'published' || projectStatus === 'completed' || projectStatus === 'archived') {
    throw jobClosed();
  }
  if (projectStatus !== null && projectStatus !== 'active') {
    throw refused('job_paused', 'This job is paused. You can apply if it opens again.');
  }
}

/** Creates a draft and its steps, or returns the draft that is already there. */
export function startApplication(
  ctx: Deps,
  expertId: string,
  { jobId }: { jobId: string },
): Promise<{ applicationId: string }> {
  return run(ctx, expertId, START_LIMIT, async (tx) => {
    const listing = await lockListing(tx, jobId);
    const [existing] = await tx
      .select({ id: applications.id, status: applications.status })
      .from(applications)
      .where(and(eq(applications.expertId, expertId), eq(applications.jobId, jobId)));
    if (existing?.status === 'draft') return { applicationId: existing.id };
    if (existing !== undefined) throw alreadyApplied();
    if (listing.status === 'draft') throw notFound();
    await checkCanApply(tx, expertId);
    checkOpen(listing);

    const steps = await tx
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
    const applicationId = newId();
    await insertDraft(
      tx,
      { id: applicationId, expertId, jobId },
      steps.map(({ id }) => id),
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
    return { applicationId };
  });
}

export async function insertDraft(
  tx: Tx,
  application: { id: string; expertId: string; jobId: string },
  jobStepIds: readonly string[],
): Promise<void> {
  await tx.insert(applications).values(application);
  if (jobStepIds.length === 0) return;
  await tx.insert(applicationSteps).values(
    jobStepIds.map((jobStepId) => ({
      applicationId: application.id,
      jobId: application.jobId,
      jobStepId,
    })),
  );
}

async function readOwned(tx: Tx, expertId: string, applicationId: string) {
  const [application] = await tx
    .select()
    .from(applications)
    .where(and(eq(applications.id, applicationId), eq(applications.expertId, expertId)));
  if (application === undefined) throw notFound();
  return application;
}

/**
 * Submits a draft with the exact CV, details and listing revision the page
 * showed. Opens the assess phase, so the first quiz is ready as soon as this
 * commits. Details aren't copied, so they can still change after this.
 */
export function submitApplication(
  ctx: Deps,
  expertId: string,
  { applicationId, revision, cvFileId: shownCv, details }: z.infer<typeof submitInput>,
): Promise<{ applicationId: string; status: ApplicationStatus }> {
  return run(ctx, expertId, SUBMIT_LIMIT, async (tx) => {
    const { jobId } = await readOwned(tx, expertId, applicationId);
    const listing = await lockListing(tx, jobId);
    await lockApplications(tx, expertId, [applicationId]);
    const application = await readOwned(tx, expertId, applicationId);
    if (application.status !== 'draft') {
      throw application.submittedAt === null ? staleState() : alreadyApplied();
    }
    await checkCanApply(tx, expertId);
    checkOpen(listing);
    if ((await readListingDetails(tx, jobId)).revision !== revision) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'job_changed',
        message: 'This job has changed. Review the new details, then submit again.',
      });
    }

    const { cvFileId, detailsComplete } = await readApplyProof(tx, expertId);
    const [cv] =
      cvFileId === null
        ? []
        : await tx
            .select({ id: files.id })
            .from(files)
            .where(and(eq(files.id, cvFileId), isNull(files.deletedAt)))
            .for('share');
    if (cv === undefined || !detailsComplete) {
      throw refused('steps_unfinished', 'Add your CV and complete your details, then submit.');
    }
    // Saves and CV changes lock the same user first, so nothing can change after
    // this check. Give the same answer whichever one changed.
    if (cv.id !== shownCv.toLowerCase() || !(await isShowingSavedDetails(tx, expertId, details))) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'details_changed',
        message: 'Your details or CV have changed. Check them, then submit again.',
      });
    }
    // Save the CV and details steps as they are now, before they freeze.
    await advanceApplication(tx, { expertId, applicationId });
    await changeStatus(tx, application, 'submitted', {
      submittedAt: await assessmentClock(tx),
      cvFileId: cv.id,
    });
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'application.submitted',
      subjectType: 'application',
      subjectId: applicationId,
      payload: { jobId, fileId: cv.id, revision, oneClick: false },
    });
    const status = await advanceApplication(tx, { expertId, applicationId });
    return { applicationId, status };
  });
}

/**
 * Only a draft can be withdrawn here. This is checked under the lock, so an old
 * Withdraw can't undo a Submit that finished first. After Submit, the expert
 * contacts the team. Later statuses also have offers and provider work to cancel.
 */
export const canWithdraw = (status: ApplicationStatus) => status === 'draft';

export function withdrawApplication(
  ctx: Deps,
  expertId: string,
  { applicationId }: { applicationId: string },
): Promise<{ applicationId: string; status: 'withdrawn' }> {
  return run(ctx, expertId, WITHDRAW_LIMIT, async (tx) => {
    await readOwned(tx, expertId, applicationId);
    await lockApplications(tx, expertId, [applicationId]);
    const application = await readOwned(tx, expertId, applicationId);
    if (!canWithdraw(application.status)) throw staleState();
    await checkActiveAccount(tx, expertId);
    await changeStatus(tx, application, 'withdrawn', { withdrawnAt: await assessmentClock(tx) });
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      expertId,
      type: 'application.withdrawn',
      subjectType: 'application',
      subjectId: applicationId,
      payload: { from: application.status, to: 'withdrawn' },
    });
    return { applicationId, status: 'withdrawn' };
  });
}
