import {
  applications,
  applicationSteps,
  assessments,
  expertProfiles,
  jobs,
  jobSteps,
  offers,
  users,
  type Application,
  type ApplicationStatus,
  type ApplicationStep,
  type ApplicationStepState,
  type StepKind,
  type Tx,
} from '@aptura/db';
import { canTransition, nextStatus } from '@aptura/domain';
import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { isTestStep, lockTestStepParents, readTestSteps } from '../../core/steps.js';
import { readApplyProof } from '../../core/pipeline/apply-proof.js';
import {
  readDecisionClock,
  readMissingProjectTests,
  readUsableConsent,
} from '../../core/pipeline/consent.js';
import { events } from './events.js';
import { openPhase, phaseOf } from '../../core/pipeline/phases.js';
import { readLatestOperation, readProof, type CurrentProof } from '../../core/pipeline/proof.js';
import { refreshApplicationTests } from './reconcile.js';

export function staleState(message = 'This has changed. Reload the page and try again.') {
  return new AppError({ code: 'CONFLICT', reason: 'stale_state', message });
}

/**
 * Locks applications, their steps and everything those depend on, in the
 * documented order. It does not lock any users. The caller must already hold
 * the expert's user row `FOR UPDATE`, taken before it read any results, and
 * keep it until commit. It also takes any stronger project or job lock it
 * needs before calling this.
 */
export async function lockApplications(
  tx: Tx,
  expertId: string,
  applicationIds: readonly string[],
): Promise<void> {
  if (applicationIds.length === 0) return;
  const steps = await readTestSteps(tx, expertId, { applicationIds, includePrerequisites: true });
  await lockTestStepParents(tx, expertId, steps, {
    assessmentIds: [
      ...new Set(
        steps.flatMap(({ assessmentId }) => (assessmentId === null ? [] : [assessmentId])),
      ),
    ],
    applicationIds,
    stabilizeOrder: true,
  });
}

/**
 * Changes an application's status. Fails if it has moved on, or if the change
 * is not allowed. The caller records the event. It must hold the expert's user
 * row `FOR UPDATE`, taken before it read any results, then `lockApplications`.
 * Without that user lock, a change that opens a phase can miss a new result.
 *
 * `decidedAt` can be a SQL `timestamptz`, because a `Date` loses microseconds.
 * A trigger sets `status_changed_at` from its own time, so the two can differ.
 */
export async function changeStatus(
  tx: Tx,
  application: Pick<Application, 'id' | 'expertId' | 'status'>,
  to: ApplicationStatus,
  set: Partial<
    Pick<
      Application,
      'submittedAt' | 'cvFileId' | 'decidedBy' | 'declineReason' | 'withdrawnAt'
    > & { decidedAt: Application['decidedAt'] | SQL<Date> }
  > = {},
): Promise<void> {
  if (!canTransition(application.status, to)) throw staleState();
  const [changed] = await tx
    .update(applications)
    .set({ ...set, status: to })
    .where(
      and(
        eq(applications.id, application.id),
        eq(applications.expertId, application.expertId),
        eq(applications.status, application.status),
      ),
    )
    .returning({ id: applications.id });
  if (changed === undefined) throw staleState();
}

interface ProofState {
  status: ApplicationStepState;
  carriedOver: boolean;
  startedAt: Date | null;
  submittedAt: Date | null;
  completedAt: Date | null;
}

const isDone = (state: ApplicationStepState) => state === 'passed' || state === 'waived';

/** What a CV, details, identity or contract step should be now, from the records behind it. */
async function readProofState(
  tx: Tx,
  application: Pick<Application, 'expertId' | 'createdAt'>,
  step: ApplicationStep,
  kind: Exclude<StepKind, 'assessment' | 'project_test'>,
  unlocked: boolean,
  creating: boolean,
  clock: string,
): Promise<ProofState> {
  const open: ProofState = {
    status: unlocked ? 'available' : 'locked',
    carriedOver: false,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
  };
  const passed = (proof: CurrentProof): ProofState => ({
    ...open,
    status: 'passed',
    // Keep a saved pass as it was. Otherwise, older proof came from earlier work.
    carriedOver:
      step.status === 'passed' ? step.carriedOver : proof.decidedAt < application.createdAt,
    startedAt: step.startedAt,
    completedAt: proof.decidedAt,
  });

  if (kind === 'cv' || kind === 'details') {
    const proof = await readApplyProof(tx, application.expertId);
    const ready = kind === 'cv' ? proof.cvFileId !== null : proof.detailsComplete;
    if (!ready) return open;
    return {
      ...open,
      status: 'passed',
      // Already there when the expert started applying, so it came from earlier.
      carriedOver: step.status === 'passed' ? step.carriedOver : creating,
      startedAt: step.startedAt,
      completedAt: step.completedAt ?? new Date(),
    };
  }

  const proof = await readProof(tx, application.expertId, kind, clock);
  if (proof !== null) return passed(proof);
  const operation = await readLatestOperation(tx, application.expertId, kind);
  if (!unlocked) {
    // Keep when a recorded rejection ended, so opening the step again does not
    // record it twice. Each operation has its own end time.
    const recorded =
      operation?.state === 'rejected' &&
      operation.reopenedAt === null &&
      (step.status === 'failed' || step.status === 'locked') &&
      sameTime(step.completedAt, operation.endedAt);
    return recorded ? { ...open, completedAt: operation.endedAt } : open;
  }
  switch (operation?.state) {
    case 'creating':
    case 'open':
    case 'waiting':
      return {
        ...open,
        status: 'in_progress',
        startedAt: operation.createdAt,
        submittedAt: operation.handedInAt,
      };
    case 'rejected':
      return operation.reopenedAt === null
        ? { ...open, status: 'failed', completedAt: operation.endedAt }
        : open;
    default:
      return open;
  }
}

const sameTime = (a: Date | null, b: Date | null) => a?.getTime() === b?.getTime();

/** Saves a changed step and records what happened. Writes nothing if it is already right. */
async function saveProofStep(
  tx: Tx,
  application: Pick<Application, 'id' | 'expertId'>,
  step: ApplicationStep,
  kind: StepKind,
  next: ProofState,
  creating: boolean,
): Promise<void> {
  const statusChanged = step.status !== next.status;
  if (
    !statusChanged &&
    step.carriedOver === next.carriedOver &&
    sameTime(step.startedAt, next.startedAt) &&
    sameTime(step.submittedAt, next.submittedAt) &&
    sameTime(step.completedAt, next.completedAt)
  )
    return;
  await tx.update(applicationSteps).set(next).where(eq(applicationSteps.id, step.id));
  // A locked step keeps the end time of a rejection it has already recorded.
  const wasRejected =
    step.status === 'failed' || (step.status === 'locked' && step.completedAt !== null);
  const retried =
    (kind === 'identity' || kind === 'contract') &&
    wasRejected &&
    next.status !== 'passed' &&
    next.completedAt === null;
  // The same end time means the same rejection, even if the step was locked in between.
  const changedOutcome =
    next.status === 'failed'
      ? (step.status !== 'failed' && step.status !== 'locked') ||
        !sameTime(step.completedAt, next.completedAt)
      : statusChanged || retried;
  // Steps carried into a new application are counted by `application.created`.
  if (!changedOutcome || creating) return;
  const event = {
    actor: null,
    subjectType: 'application_step' as const,
    subjectId: step.id,
    expertId: application.expertId,
  };
  if (next.status === 'passed' || next.status === 'failed') {
    await recordModuleEvent(tx, events, {
      ...event,
      type: 'step.completed',
      payload: {
        applicationId: application.id,
        projectId: null,
        stepKind: kind,
        assessmentId: null,
        assessmentKind: null,
        attemptId: null,
        endReason: null,
        passed: next.status === 'passed',
        score: null,
        carriedOver: next.carriedOver,
        cause: 'proof',
      },
    });
  } else if (step.status === 'passed' || retried) {
    const retryCause = kind === 'identity' ? 'identity_retry' : 'contract_retry';
    await recordModuleEvent(tx, events, {
      ...event,
      type: 'step.reopened',
      payload: { stepKind: kind, attemptId: null, cause: retried ? retryCause : 'proof_expired' },
    });
  }
}

export function readSteps(tx: Tx, applicationId: string) {
  return tx
    .select({
      step: applicationSteps,
      kind: jobSteps.kind,
      assessmentId: jobSteps.assessmentId,
      position: jobSteps.position,
    })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(eq(applicationSteps.applicationId, applicationId))
    .orderBy(asc(jobSteps.position));
}

/**
 * Allows the same accounts as `checkAccount` in the onboarding module, and
 * `ready.test.ts` tests the two together. A paused expert can still become
 * ready. An erased expert, or a missing or unknown value, can't.
 *
 * It reads both rows after the caller has locked the user. Anything that
 * changes an account or pool status must lock the user first, as erasure does.
 */
async function hasUsableAccount(tx: Tx, expertId: string): Promise<boolean> {
  const [account] = await tx
    .select({
      status: users.status,
      anonymizedAt: users.anonymizedAt,
      pool: expertProfiles.poolStatus,
    })
    .from(users)
    .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
    .where(eq(users.id, expertId));
  return (
    account?.status === 'active' &&
    account.anonymizedAt === null &&
    (account.pool === 'active' || account.pool === 'paused')
  );
}

/** Everything that must still be true, beyond the steps, before someone is ready to staff. */
async function canBecomeReady(tx: Tx, application: Application, clock: string): Promise<boolean> {
  if (!(await hasUsableAccount(tx, application.expertId))) return false;
  if ((await readProof(tx, application.expertId, 'identity', clock)) === null) return false;
  if ((await readProof(tx, application.expertId, 'contract', clock)) === null) return false;
  // A replacement that has no answer yet leaves no accepted offer, even when
  // the job has no project terms to check below.
  const [offer] = await tx
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.applicationId, application.id), eq(offers.status, 'accepted')));
  if (offer === undefined) return false;
  const [job] = await tx
    .select({ projectId: jobs.projectId })
    .from(jobs)
    .where(eq(jobs.id, application.jobId));
  if (job?.projectId == null) return job !== undefined; // An evergreen job has no project terms.
  const target = {
    expertId: application.expertId,
    projectId: job.projectId,
    applicationId: application.id,
    clock,
  };
  // Agreeing to another application's offer for this project does not count.
  if ((await readUsableConsent(tx, target)) === null) return false;
  const missing = await readMissingProjectTests(tx, target);
  return missing.length === 0;
}

/**
 * Brings an application up to date: opens the next step, updates steps from
 * the current records, then makes the changes the system makes by itself. Ops
 * and expert decisions are never made here. Running it again changes nothing.
 *
 * The caller holds the expert's user row `FOR NO KEY UPDATE` or stronger, taken
 * before it read any results, then `lockApplications`. Nothing here may take a
 * stronger user lock or lock another user. Before the application can become
 * ready, the caller must also hold its project `FOR SHARE` or stronger, taken
 * before `lockApplications`. Pass `clock` to share one time with other checks.
 */
export async function advanceApplication(
  tx: Tx,
  input: { expertId: string; applicationId: string; creating?: boolean; clock?: string },
): Promise<ApplicationStatus> {
  const clock = input.clock ?? (await readDecisionClock(tx));
  for (;;) {
    const [application] = await tx
      .select()
      .from(applications)
      .where(
        and(eq(applications.id, input.applicationId), eq(applications.expertId, input.expertId)),
      );
    if (application === undefined) throw new Error('The application does not exist');
    const phase = openPhase(application.status);
    if (phase === null) return application.status;

    const creating = input.creating === true && application.status === 'draft';
    if (phase !== 'apply') {
      await refreshApplicationTests(tx, input.expertId, application.id, clock);
    }
    let unlocked = true;
    let proofRead = false;
    for (const { step, kind } of await readSteps(tx, application.id)) {
      if (phaseOf(kind) !== phase) continue;
      if (isTestStep(kind)) {
        // A proof step before this test can open it, and it may already be
        // passed. Update it before deciding whether to open the next step.
        if (proofRead) await refreshApplicationTests(tx, input.expertId, application.id, clock);
        proofRead = false;
        const [saved] = await tx
          .select({ status: applicationSteps.status })
          .from(applicationSteps)
          .where(eq(applicationSteps.id, step.id));
        unlocked &&= saved !== undefined && isDone(saved.status);
        continue;
      }
      proofRead = true;
      const next = await readProofState(tx, application, step, kind, unlocked, creating, clock);
      if (step.status !== 'waived') {
        await saveProofStep(tx, application, step, kind, next, creating);
      }
      unlocked &&= step.status === 'waived' || isDone(next.status);
    }

    const steps = (await readSteps(tx, application.id))
      // Before a decision, later phases must not hold the application up.
      .filter(({ kind }) => phase === 'onboard' || phaseOf(kind) === phase)
      .map(({ step, kind }) => ({ kind, state: step.status }));
    const to = nextStatus(application, steps);
    if (to === application.status) return to;
    if (to === 'ready' && !(await canBecomeReady(tx, application, clock))) {
      return application.status;
    }
    await changeStatus(tx, application, to);
    const event = {
      actor: null,
      subjectType: 'application' as const,
      subjectId: application.id,
      expertId: application.expertId,
    };
    if (application.status === 'submitted' && to === 'in_assessment') {
      await recordModuleEvent(tx, events, {
        ...event,
        type: 'application.advanced',
        payload: { from: application.status, to },
      });
    } else if (application.status === 'onboarding' && to === 'ready') {
      await recordModuleEvent(tx, events, {
        ...event,
        type: 'application.onboarded',
        payload: { from: application.status, to },
      });
    } else {
      throw new Error('Unexpected automatic status change');
    }
  }
}

/** The expert's applications that new identity, contract, consent or test proof can move. */
export async function listOnboardingApplications(
  tx: Tx,
  expertId: string,
): Promise<readonly { id: string; projectId: string | null }[]> {
  return tx
    .select({ id: applications.id, projectId: jobs.projectId })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(and(eq(applications.expertId, expertId), eq(applications.status, 'onboarding')))
    .orderBy(asc(applications.id));
}

/** Published assessments only: anything else cannot be attached to a job. */
export async function readActiveAssessments(tx: Tx, ids: readonly string[]) {
  if (ids.length === 0) return [];
  return tx
    .select({ id: assessments.id, kind: assessments.kind })
    .from(assessments)
    .where(and(inArray(assessments.id, ids), eq(assessments.status, 'active')));
}
