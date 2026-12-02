import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessments,
  events as eventRows,
  expertStepResults,
  jobs,
  readAssessmentResultCandidate,
  readSavedAssessmentAttempts,
  type AssessmentKind,
  type TestStepKind,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { AttemptProgress } from '../../contracts/attempts.js';
import { toAttemptProgress } from '../../contracts/attempts.js';
import { recordModuleEvent, type EventInput } from '../../core/events/record-event.js';
import { readDecisionClock } from '../../core/pipeline/consent.js';
import {
  isTestStep,
  lockAttemptExpert,
  lockTestStepParents,
  readNewestStepAttempt,
  readTestSteps,
  type TestStepState,
} from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { events } from './events.js';
import { readPreviousSittingId } from './step-state.js';
import { planTestStep, planTestSteps, type PlannedTest } from './test-plan.js';

const timestamp = (exact: string | null) => (exact === null ? null : sql`${exact}::timestamptz`);
type Key = Parameters<typeof readAssessmentResultCandidate>[1];
type Candidate = Awaited<ReturnType<typeof readAssessmentResultCandidate>>;
type TestStep = Awaited<ReturnType<typeof readTestSteps>>[number];

async function projectResult(tx: Tx, key: Key, candidate: Candidate) {
  const { expertId, assessmentId, kind } = key;
  const where = and(
    eq(expertStepResults.expertId, expertId),
    eq(expertStepResults.assessmentId, assessmentId),
    eq(expertStepResults.kind, kind),
  );
  if (candidate === null) {
    const [deleted] = await tx
      .delete(expertStepResults)
      .where(where)
      .returning({ id: expertStepResults.id });
    return deleted !== undefined;
  }

  const [sourceApplication] =
    candidate.sourceApplicationId === null
      ? []
      : await tx
          .select({ id: applications.id })
          .from(applications)
          .where(
            and(
              eq(applications.id, candidate.sourceApplicationId),
              eq(applications.expertId, expertId),
            ),
          );
  const fields = {
    status: candidate.status,
    score: candidate.score,
    sourceAttemptId: candidate.source.kind === 'attempt' ? candidate.source.id : null,
    sourceBaselineId: candidate.source.kind === 'baseline' ? candidate.source.id : null,
    sourceApplicationId: sourceApplication?.id ?? null,
    decidedAt: sql`${candidate.decidedAt}::timestamptz`,
    expiresAt: timestamp(candidate.expiresAt),
  };
  const [saved] = await tx
    .insert(expertStepResults)
    .values({ ...key, ...fields })
    .onConflictDoUpdate({
      target: [expertStepResults.expertId, expertStepResults.kind, expertStepResults.assessmentId],
      set: fields,
      setWhere: sql`(
        ${expertStepResults.status}, ${expertStepResults.score},
        ${expertStepResults.sourceAttemptId},
        ${expertStepResults.sourceBaselineId}, ${expertStepResults.sourceApplicationId},
        ${expertStepResults.decidedAt}, ${expertStepResults.expiresAt}
      ) IS DISTINCT FROM (
        excluded.status, excluded.score, excluded.source_attempt_id, excluded.source_baseline_id,
        excluded.source_application_id, excluded.decided_at, excluded.expires_at
      )`,
    })
    .returning({ id: expertStepResults.id });
  return saved !== undefined;
}

async function updateStep(tx: Tx, stepId: string, next: TestStepState) {
  const values = {
    status: next.status,
    score: next.score,
    carriedOver: next.carriedOver,
    resultAttemptId: next.resultAttemptId,
    resultBaselineId: next.resultBaselineId,
    startedAt: timestamp(next.startedAt),
    submittedAt: timestamp(next.submittedAt),
    completedAt: timestamp(next.completedAt),
  };
  const [changed] = await tx
    .update(applicationSteps)
    .set(values)
    .where(
      and(
        eq(applicationSteps.id, stepId),
        sql`(
      ${applicationSteps.status}, ${applicationSteps.score}, ${applicationSteps.carriedOver},
      ${applicationSteps.resultAttemptId}, ${applicationSteps.resultBaselineId},
      ${applicationSteps.startedAt}, ${applicationSteps.submittedAt}, ${applicationSteps.completedAt}
    ) IS DISTINCT FROM (
      ${next.status}::text, ${next.score}::numeric, ${next.carriedOver}::boolean,
      ${next.resultAttemptId}::uuid, ${next.resultBaselineId}::uuid,
      ${timestamp(next.startedAt)}::timestamptz, ${timestamp(next.submittedAt)}::timestamptz,
      ${timestamp(next.completedAt)}::timestamptz
    )`,
      ),
    )
    .returning({ id: applicationSteps.id });
  return changed !== undefined;
}

async function progressFor(
  tx: Tx,
  expertId: string,
  attemptId: string,
): Promise<AttemptProgress | null> {
  const [saved] = await readSavedAssessmentAttempts(tx, expertId, [attemptId]);
  return saved === undefined ? null : toAttemptProgress(saved);
}

async function waitingEvent(tx: Tx, event: EventInput<'step.submitted'>) {
  const [previous] = await tx
    .select({ payload: eventRows.payload })
    .from(eventRows)
    .where(
      and(
        eq(eventRows.subjectId, event.subjectId),
        eq(eventRows.type, event.type),
        sql`${eventRows.payload}->>'attemptId' = ${event.payload.attemptId}`,
        event.expertId === undefined ? undefined : eq(eventRows.expertId, event.expertId),
      ),
    )
    .orderBy(desc(eventRows.occurredAt), desc(eventRows.id))
    .limit(1);
  const saved = events['step.submitted'].schema.safeParse(previous?.payload);
  if (
    saved.success &&
    saved.data['attemptId'] === event.payload.attemptId &&
    saved.data['awaiting'] === event.payload.awaiting
  )
    return;
  await recordModuleEvent(tx, events, event);
}

async function completionEvent(tx: Tx, event: EventInput<'step.completed'>, restored: boolean) {
  if (restored) {
    // A prerequisite can relock a completed step without changing its decision.
    const [previous] = await tx
      .select({ type: eventRows.type, payload: eventRows.payload })
      .from(eventRows)
      .where(
        and(
          eq(eventRows.subjectId, event.subjectId),
          inArray(eventRows.type, ['step.completed', 'step.reopened']),
        ),
      )
      .orderBy(desc(eventRows.occurredAt), desc(eventRows.id))
      .limit(1);
    if (previous?.type === 'step.completed') {
      const saved = events['step.completed'].schema.safeParse(previous.payload);
      if (
        saved.success &&
        Object.entries(event.payload).every(
          ([field, value]) => field === 'cause' || saved.data[field] === value,
        )
      )
        return;
    }
  }
  await recordModuleEvent(tx, events, event);
}

/** Saves a planned step and records what changed. */
async function reconcileStep(
  tx: Tx,
  { target, key, sitting, state: next }: PlannedTest,
  assessmentKind: AssessmentKind,
) {
  const { step } = target;
  const progress = sitting === null ? null : await progressFor(tx, key.expertId, sitting.id);
  const previousSittingId =
    step.status === 'in_progress' && next.status !== 'in_progress'
      ? await readPreviousSittingId(tx, step.id)
      : null;
  const changed = await updateStep(tx, step.id, next);
  const previousId = step.resultAttemptId ?? previousSittingId;
  const previous =
    changed && previousId !== null && previousId !== next.resultAttemptId
      ? await progressFor(tx, key.expertId, previousId)
      : null;
  const event = {
    actor: null,
    subjectType: 'application_step' as const,
    subjectId: step.id,
    expertId: key.expertId,
  };
  const identity = {
    applicationId: step.applicationId,
    projectId: key.kind === 'project_test' ? target.projectId : null,
    stepKind: key.kind,
    assessmentId: key.assessmentId,
    assessmentKind,
  };
  if (next.status === 'in_progress' && progress?.state === 'waiting') {
    await waitingEvent(tx, {
      ...event,
      type: 'step.submitted',
      payload: {
        ...identity,
        attemptId: progress.attemptId,
        awaiting: progress.awaiting,
        endReason: progress.endReason,
      },
    });
  } else if (changed && (next.status === 'passed' || next.status === 'failed')) {
    const decision =
      next.resultAttemptId === null
        ? null
        : next.resultAttemptId === progress?.attemptId
          ? progress
          : await progressFor(tx, key.expertId, next.resultAttemptId);
    const sameSource =
      step.resultAttemptId !== null && step.resultAttemptId === next.resultAttemptId;
    const cause = sameSource
      ? 'correction'
      : previous?.state === 'voided'
        ? 'fallback'
        : 'decision';
    await completionEvent(
      tx,
      {
        ...event,
        type: 'step.completed',
        payload: {
          ...identity,
          attemptId: decision?.state === 'decided' ? decision.attemptId : null,
          endReason: decision?.state === 'decided' ? decision.endReason : null,
          passed: next.status === 'passed',
          score: next.score,
          carriedOver: next.carriedOver,
          cause,
        },
      },
      step.status === 'locked',
    );
  } else if (
    changed &&
    (next.status === 'available' || (next.status === 'locked' && previous?.state === 'voided')) &&
    (step.status === 'passed' || step.status === 'failed' || step.status === 'in_progress')
  ) {
    const cause =
      previous?.state === 'voided'
        ? 'attempt_voided'
        : step.carriedOver
          ? 'carried_result_ended'
          : progress?.state === 'decided' && progress.passed
            ? 'attempt_expired'
            : 'attempt_ended';
    await recordModuleEvent(tx, events, {
      ...event,
      type: 'step.reopened',
      payload: {
        stepKind: key.kind,
        attemptId: previousId ?? progress?.attemptId ?? null,
        cause,
      },
    });
  }
}

/**
 * Brings one application's test steps up to date from the saved attempts,
 * without waiting for their queued jobs. Use it before a decision that relies
 * on them. Frozen and waived steps stay as they are, and repeating it changes
 * nothing. It never writes the shared result. Only the job does, so the job
 * still sees what changed, records its events and updates other applications.
 *
 * It makes a new plan each time, because earlier steps may have changed since
 * the last one, and saves exactly that plan.
 *
 * The caller holds the expert's user row `FOR NO KEY UPDATE` or stronger, taken
 * before it read any results, then `lockApplications`.
 */
export async function refreshApplicationTests(
  tx: Tx,
  expertId: string,
  applicationId: string,
  sharedClock?: string,
): Promise<void> {
  const clock = sharedClock ?? (await readDecisionClock(tx));
  for (const planned of await planTestSteps(tx, { expertId, applicationId, clock })) {
    const [assessment] = await tx
      .select({ kind: assessments.kind })
      .from(assessments)
      .where(eq(assessments.id, planned.key.assessmentId));
    if (assessment === undefined) throw new Error('The test does not exist');
    await reconcileStep(tx, planned, assessment.kind);
  }
}

async function readLatestProjectSitting(
  tx: Tx,
  { expertId, assessmentId }: Key,
  projectId: string,
) {
  const [latest] = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.assessmentId, assessmentId),
        eq(assessmentAttempts.projectId, projectId),
        sql`${assessmentAttempts.applicationStepId} IS NULL`,
        ne(assessmentAttempts.status, 'voided'),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);
  return latest?.id ?? null;
}

async function reconcileProjectResult(
  tx: Tx,
  key: Key,
  projectId: string,
  assessmentKind: AssessmentKind,
  candidate: Candidate,
  changed: boolean,
  previous: { sourceId: string; projectId: string | null; stepId: string | null } | null,
) {
  const event = {
    actor: null,
    subjectType: 'project' as const,
    subjectId: projectId,
    expertId: key.expertId,
  };
  const identity = {
    applicationId: null,
    projectId,
    assessmentId: key.assessmentId,
    assessmentKind,
    stepKind: 'project_test' as const,
  };
  const latest = await readLatestProjectSitting(tx, key, projectId);
  const progress = latest === null ? null : await progressFor(tx, key.expertId, latest);
  if (progress?.state === 'waiting') {
    await waitingEvent(tx, {
      ...event,
      type: 'step.submitted',
      payload: {
        ...identity,
        attemptId: progress.attemptId,
        awaiting: progress.awaiting,
        endReason: progress.endReason,
      },
    });
  }
  if (!changed) return;
  const [decided] =
    candidate?.source.kind !== 'attempt'
      ? []
      : await tx
          .select({
            projectId: assessmentAttempts.projectId,
            stepId: assessmentAttempts.applicationStepId,
          })
          .from(assessmentAttempts)
          .where(eq(assessmentAttempts.id, candidate.source.id));
  const voided =
    previous?.projectId === projectId &&
    previous.stepId === null &&
    (await progressFor(tx, key.expertId, previous.sourceId))?.state === 'voided';
  if (
    candidate?.source.kind !== 'attempt' ||
    decided?.projectId !== projectId ||
    decided.stepId !== null
  ) {
    if (voided) {
      await recordModuleEvent(tx, events, {
        ...event,
        type: 'step.reopened',
        payload: {
          stepKind: 'project_test',
          attemptId: previous.sourceId,
          cause: 'attempt_voided',
        },
      });
    }
    return;
  }
  const decision = await progressFor(tx, key.expertId, candidate.source.id);
  if (decision?.state !== 'decided') return;
  let cause: 'decision' | 'correction' | 'fallback' = 'decision';
  if (previous?.sourceId === candidate.source.id) cause = 'correction';
  else if (voided) cause = 'fallback';
  await recordModuleEvent(tx, events, {
    ...event,
    type: 'step.completed',
    payload: {
      ...identity,
      attemptId: decision.attemptId,
      endReason: decision.endReason,
      passed: decision.passed,
      score: decision.score,
      carriedOver: false,
      cause,
    },
  });
}

function addSource(attemptIds: Set<string>, baselineIds: Set<string>, source: Candidate) {
  if (source?.source.kind === 'attempt') attemptIds.add(source.source.id);
  if (source?.source.kind === 'baseline') baselineIds.add(source.source.id);
}

/** A project link changed before it was locked, so the whole transaction must start again. */
class Restart extends Error {}

/**
 * Locks every row this job and the advances after it can use, in the
 * documented order. Projects and jobs are held `FOR SHARE`, so a project's
 * status and a job's project stay as read. Consents, contracts, identity
 * checks and provider operations have no row locks here: everything that
 * writes them holds the expert's user row in a mode that waits for this job.
 */
async function lockReconcileRows(
  tx: Tx,
  key: Key,
  attemptId: string,
  participants: readonly TestStep[],
  projectIds: readonly string[],
  priorAttemptId: string | undefined,
  openApplicationIds: readonly string[],
) {
  const attemptIds = new Set([attemptId]);
  if (priorAttemptId !== undefined) attemptIds.add(priorAttemptId);
  const baselineIds = new Set<string>();
  const applicationIds = new Set<string>(openApplicationIds);
  const resultKeys = new Map<string, Key>([[`${key.kind}:${key.assessmentId}`, key]]);

  for (const target of participants) {
    const { step, kind, assessmentId } = target;
    if (!isTestStep(kind) || assessmentId === null) continue;
    resultKeys.set(`${kind}:${assessmentId}`, { ...key, kind, assessmentId });
    const sitting = await readNewestStepAttempt(tx, step.id, assessmentId);
    if (sitting !== null) attemptIds.add(sitting.id);
    if (step.resultAttemptId !== null) attemptIds.add(step.resultAttemptId);
    if (step.resultBaselineId !== null) baselineIds.add(step.resultBaselineId);
    if (step.status === 'in_progress') {
      const previous = await readPreviousSittingId(tx, step.id);
      if (previous !== null) attemptIds.add(previous);
    }
  }

  for (const resultKey of resultKeys.values()) {
    const candidate = await readAssessmentResultCandidate(tx, resultKey);
    addSource(attemptIds, baselineIds, candidate);
    if (candidate?.sourceApplicationId != null) applicationIds.add(candidate.sourceApplicationId);
  }
  for (const projectId of projectIds) {
    const latest = await readLatestProjectSitting(tx, key, projectId);
    if (latest !== null) attemptIds.add(latest);
  }

  const sources = await tx
    .select({
      versionId: assessmentAttempts.assessmentVersionId,
      projectId: assessmentAttempts.projectId,
      applicationId: assessmentAttempts.applicationId,
      stepId: assessmentAttempts.applicationStepId,
    })
    .from(assessmentAttempts)
    .where(inArray(assessmentAttempts.id, [...attemptIds]));
  const sourceSteps = new Map(participants.map((target) => [target.step.id, target]));
  for (const source of sources) {
    if (source.applicationId !== null) applicationIds.add(source.applicationId);
    if (source.stepId === null || sourceSteps.has(source.stepId)) continue;
    const [step] = await readTestSteps(tx, key.expertId, { stepId: source.stepId });
    if (step !== undefined) sourceSteps.set(step.step.id, step);
  }
  const lockedSteps = [...sourceSteps.values()];
  const sourceProjectIds = [
    ...projectIds,
    ...sources.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])),
  ];
  await lockTestStepParents(tx, key.expertId, lockedSteps, {
    assessmentIds: [...resultKeys.values()].map(({ assessmentId }) => assessmentId),
    versionIds: sources.map(({ versionId }) => versionId),
    projectIds: sourceProjectIds,
    applicationIds: [...applicationIds],
    stabilizeOrder: true,
    holdProjects: true,
  });
  // A job could have moved to another project before it was locked. That
  // project must not be locked late, so start again with the new link.
  const lockedProjects = new Set([
    ...sourceProjectIds,
    ...lockedSteps.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])),
  ]);
  if (lockedSteps.length > 0) {
    const links = await tx
      .select({ projectId: jobs.projectId })
      .from(jobs)
      .where(
        inArray(
          jobs.id,
          lockedSteps.map(({ step }) => step.jobId),
        ),
      );
    if (links.some(({ projectId }) => projectId !== null && !lockedProjects.has(projectId))) {
      throw new Restart();
    }
  }

  // Attempt writers serialize on the expert. Use the write lock only for the
  // trigger, since cutoff can settle it, and lock all sources in UUID order.
  let triggerStatus: typeof assessmentAttempts.$inferSelect.status | undefined;
  for (const id of [...attemptIds].sort()) {
    const [row] = await tx
      .select({ status: assessmentAttempts.status })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, id))
      .for(id === attemptId ? 'no key update' : 'key share');
    if (id === attemptId) triggerStatus = row?.status;
  }
  if (baselineIds.size > 0) {
    await tx
      .select({ id: assessmentResultBaselines.id })
      .from(assessmentResultBaselines)
      .where(inArray(assessmentResultBaselines.id, [...baselineIds]))
      .orderBy(asc(assessmentResultBaselines.id))
      .for('key share');
  }
  return triggerStatus;
}

const MAX_RESTARTS = 3;

/**
 * Updates the shared result and every open step for one changed attempt, then
 * advances the expert's applications it can move. For a project test that is
 * every application in onboarding, because a project can require a test that
 * is not one of their steps.
 */
export async function reconcileAttempt(
  payload: { attemptId: string },
  ctx: JobContext,
): Promise<void> {
  for (let restarts = 0; ; restarts += 1) {
    try {
      return await reconcileOnce(payload, ctx);
    } catch (error) {
      if (!(error instanceof Restart) || restarts >= MAX_RESTARTS) throw error;
    }
  }
}

function reconcileOnce({ attemptId }: { attemptId: string }, ctx: JobContext): Promise<void> {
  return retryableTransaction(ctx.db, async (tx) => {
    const { applicationLifecycle } = ctx.seams;
    const [link] = await tx
      .select({
        expertId: assessmentAttempts.expertId,
        applicationStepId: assessmentAttempts.applicationStepId,
        projectId: assessmentAttempts.projectId,
        assessmentId: assessmentAttempts.assessmentId,
      })
      .from(assessmentAttempts)
      .where(eq(assessmentAttempts.id, attemptId));
    if (link === undefined) return;
    const owner = await lockAttemptExpert(tx, link.expertId);
    if (owner === null || owner.anonymizedAt !== null) return;
    const [step] =
      link.applicationStepId === null
        ? []
        : await readTestSteps(tx, link.expertId, { stepId: link.applicationStepId });
    const kind: TestStepKind | null =
      step?.assessmentId === link.assessmentId && isTestStep(step.kind)
        ? step.kind
        : link.applicationStepId === null && link.projectId !== null
          ? 'project_test'
          : null;
    if (kind === null) return;
    const key = { expertId: link.expertId, assessmentId: link.assessmentId, kind };
    const [prior] = await tx
      .select({
        sourceId: assessmentAttempts.id,
        projectId: assessmentAttempts.projectId,
        stepId: assessmentAttempts.applicationStepId,
      })
      .from(expertStepResults)
      .innerJoin(assessmentAttempts, eq(assessmentAttempts.id, expertStepResults.sourceAttemptId))
      .where(
        and(
          eq(expertStepResults.expertId, key.expertId),
          eq(expertStepResults.kind, key.kind),
          eq(expertStepResults.assessmentId, key.assessmentId),
        ),
      );
    const scope = { assessmentId: key.assessmentId, kind };
    const targets = await readTestSteps(tx, key.expertId, scope);
    const applicationIds = [...new Set(targets.map(({ step }) => step.applicationId))];
    const onboarding =
      kind === 'project_test' ? await applicationLifecycle.listOnboarding(tx, key.expertId) : [];
    const openApplicationIds = [
      ...new Set([...applicationIds, ...onboarding.map(({ id }) => id)]),
    ].sort();
    const participants =
      openApplicationIds.length === 0
        ? []
        : await readTestSteps(tx, key.expertId, {
            applicationIds: openApplicationIds,
            includePrerequisites: true,
            openPhase: kind,
          });
    const initialCandidate = await readAssessmentResultCandidate(tx, key);
    const [candidateBinding] =
      initialCandidate?.source.kind === 'attempt'
        ? await tx
            .select({
              projectId: assessmentAttempts.projectId,
              stepId: assessmentAttempts.applicationStepId,
            })
            .from(assessmentAttempts)
            .where(eq(assessmentAttempts.id, initialCandidate.source.id))
        : [];
    const projectIds = [
      ...new Set(
        [link.projectId, candidateBinding?.projectId, prior?.projectId].filter(
          (id): id is string => id != null,
        ),
      ),
    ];
    const triggerStatus = await lockReconcileRows(
      tx,
      key,
      attemptId,
      participants,
      projectIds,
      prior?.sourceId,
      openApplicationIds,
    );
    if (triggerStatus === undefined) return;
    const clock = await readDecisionClock(tx);
    if (triggerStatus === 'in_progress') {
      await ctx.seams.attemptCutoff.closeIfDue(tx, {
        attemptId,
        expertId: key.expertId,
        asOf: new Date(clock),
      });
    }
    const [assessment] = await tx
      .select({ kind: assessments.kind })
      .from(assessments)
      .where(eq(assessments.id, key.assessmentId));
    if (assessment === undefined) return;
    const candidate = await readAssessmentResultCandidate(tx, key);
    const changed = await projectResult(tx, key, candidate);
    for (const projectId of projectIds) {
      if (
        (link.applicationStepId === null && link.projectId === projectId) ||
        (candidateBinding?.stepId === null && candidateBinding.projectId === projectId) ||
        (prior?.stepId === null && prior.projectId === projectId)
      ) {
        await reconcileProjectResult(
          tx,
          key,
          projectId,
          assessment.kind,
          candidate,
          changed,
          prior ?? null,
        );
      }
    }
    if (applicationIds.length > 0) {
      const locked = new Set(participants.map(({ step }) => step.id));
      await reconcileSteps(tx, key, applicationIds, locked, candidate, clock);
    }
    for (const applicationId of openApplicationIds) {
      await applicationLifecycle.advance(tx, { expertId: key.expertId, applicationId, clock });
    }
  });
}

/** Updates the changed test's steps and the tests after them, in position order. */
async function reconcileSteps(
  tx: Tx,
  key: Key,
  applicationIds: readonly string[],
  locked: ReadonlySet<string>,
  candidate: Candidate,
  clock: string,
): Promise<void> {
  const current = (
    await readTestSteps(tx, key.expertId, { applicationIds, openPhase: key.kind })
  ).filter(({ step, kind }) => locked.has(step.id) && kind === key.kind);
  const firstPosition = new Map<string, number>();
  for (const { step, position, assessmentId } of current) {
    if (assessmentId !== key.assessmentId) continue;
    firstPosition.set(
      step.applicationId,
      Math.min(position, firstPosition.get(step.applicationId) ?? Infinity),
    );
  }
  const following = current.filter(
    ({ step, position }) => position >= (firstPosition.get(step.applicationId) ?? Infinity),
  );
  const assessmentIds = [
    ...new Set(
      following.flatMap(({ assessmentId }) => (assessmentId === null ? [] : [assessmentId])),
    ),
  ];
  if (assessmentIds.length === 0) return;
  const kinds = new Map(
    (
      await tx
        .select({ id: assessments.id, kind: assessments.kind })
        .from(assessments)
        .where(inArray(assessments.id, assessmentIds))
    ).map(({ id, kind }) => [id, kind]),
  );

  for (const participant of following.sort((a, b) => a.position - b.position)) {
    // Earlier writes in this pass can change the prerequisite state.
    const [target] = await readTestSteps(tx, key.expertId, { stepId: participant.step.id });
    if (target === undefined || target.assessmentId === null || target.kind !== key.kind) continue;
    const assessmentKind = kinds.get(target.assessmentId);
    if (assessmentKind === undefined) continue;
    // Earlier steps are already saved, so this plans from their saved states.
    const planned = await planTestStep(
      tx,
      target,
      key.expertId,
      clock,
      target.assessmentId === key.assessmentId ? { candidate } : {},
    );
    if (planned !== null) await reconcileStep(tx, planned, assessmentKind);
  }
}
