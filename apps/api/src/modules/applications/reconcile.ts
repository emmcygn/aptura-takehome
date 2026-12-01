import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentResultBaselines,
  assessmentClock,
  assessments,
  events as eventRows,
  expertStepResults,
  readAssessmentResultCandidate,
  readSavedAssessmentAttempts,
  type AssessmentKind,
  type TestStepKind,
  type Tx,
} from '@aptura/db';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import type { AttemptProgress } from '../../contracts/attempts.js';
import { toAttemptProgress } from '../../contracts/attempts.js';
import { recordModuleEvent, type EventInput } from '../../core/events/record-event.js';
import {
  chooseTestStepState,
  currentDecision,
  isOpenTestPhase,
  isTestStep,
  lockAttemptExpert,
  lockTestStepParents,
  readNewestStepAttempt,
  readTestPrerequisites,
  readTestSteps,
  type TestStepState,
} from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { JobContext } from '../../core/jobs/handler.js';
import { events } from './events.js';
import { readPreviousSittingId } from './step-state.js';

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

async function canUnlock(tx: Tx, target: TestStep, expertId: string, clock: string) {
  for (const { step, kind, assessmentId } of await readTestPrerequisites(tx, target)) {
    if (step.status === 'waived') continue;
    if (step.status !== 'passed') return false;
    if (isTestStep(kind) && assessmentId !== null) {
      const candidate = await readAssessmentResultCandidate(tx, { expertId, assessmentId, kind });
      if (
        candidate?.status !== 'passed' ||
        !currentDecision(candidate.decidedAt, candidate.expiresAt, clock) ||
        (candidate.source.kind === 'attempt' ? step.resultAttemptId : step.resultBaselineId) !==
          candidate.source.id
      )
        return false;
    }
  }
  return true;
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

async function reconcileStep(
  tx: Tx,
  target: TestStep,
  key: Key,
  candidate: Candidate,
  assessmentKind: AssessmentKind,
  clock: string,
) {
  const { step } = target;
  if (!isOpenTestPhase(target.applicationStatus, key.kind) || step.status === 'waived') return;
  const selected = await readNewestStepAttempt(tx, step.id, key.assessmentId);
  const progress = selected === null ? null : await progressFor(tx, key.expertId, selected.id);
  const next = chooseTestStepState(
    selected,
    candidate,
    clock,
    await canUnlock(tx, target, key.expertId, clock),
  );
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
    await recordModuleEvent(tx, events, {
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
    });
  } else if (
    changed &&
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

async function reconcileProjectResult(
  tx: Tx,
  key: Key,
  projectId: string,
  assessmentKind: AssessmentKind,
  candidate: Candidate,
  changed: boolean,
  previous: { sourceId: string; projectId: string | null; stepId: string | null } | null,
) {
  const [latest] = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, key.expertId),
        eq(assessmentAttempts.assessmentId, key.assessmentId),
        eq(assessmentAttempts.projectId, projectId),
        sql`${assessmentAttempts.applicationStepId} IS NULL`,
        ne(assessmentAttempts.status, 'voided'),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);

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
  const progress = latest === undefined ? null : await progressFor(tx, key.expertId, latest.id);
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

async function lockAttempt(tx: Tx, attemptId: string) {
  const [attempt] = await tx
    .select({ status: assessmentAttempts.status })
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, attemptId))
    .for('no key update');
  return attempt;
}

export function reconcileAttempt({ attemptId }: { attemptId: string }, ctx: JobContext) {
  return retryableTransaction(ctx.db, async (tx) => {
    const [link] = await tx
      .select({
        expertId: assessmentAttempts.expertId,
        applicationStepId: assessmentAttempts.applicationStepId,
        projectId: assessmentAttempts.projectId,
        assessmentId: assessmentAttempts.assessmentId,
        assessmentVersionId: assessmentAttempts.assessmentVersionId,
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
    const participants =
      applicationIds.length === 0 ? [] : await readTestSteps(tx, key.expertId, { applicationIds });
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
    await lockTestStepParents(tx, key.expertId, participants, {
      assessmentIds: [
        key.assessmentId,
        ...participants.flatMap(({ assessmentId }) =>
          assessmentId === null ? [] : [assessmentId],
        ),
      ],
      versionIds: [link.assessmentVersionId],
      projectIds,
      applicationIds:
        initialCandidate?.sourceApplicationId == null ? [] : [initialCandidate.sourceApplicationId],
    });
    const candidateAttempt =
      initialCandidate?.source.kind === 'attempt' ? initialCandidate.source.id : null;
    const attemptIds = [
      ...new Set(candidateAttempt === null ? [attemptId] : [attemptId, candidateAttempt]),
    ].sort();
    let trigger: Awaited<ReturnType<typeof lockAttempt>>;
    for (const id of attemptIds) {
      if (id === attemptId) trigger = await lockAttempt(tx, id);
      else
        await tx
          .select({ id: assessmentAttempts.id })
          .from(assessmentAttempts)
          .where(eq(assessmentAttempts.id, id))
          .for('key share');
    }
    if (initialCandidate?.source.kind === 'baseline') {
      await tx
        .select({ id: assessmentResultBaselines.id })
        .from(assessmentResultBaselines)
        .where(eq(assessmentResultBaselines.id, initialCandidate.source.id))
        .for('key share');
    }
    if (trigger === undefined) return;
    const asOf = await assessmentClock(tx);
    if (trigger.status === 'in_progress') {
      await ctx.seams.attemptCutoff.closeIfDue(tx, { attemptId, expertId: key.expertId, asOf });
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
    const clock = asOf.toISOString().replace('Z', '000Z');
    const locked = new Set(targets.map((target) => target.step.id));
    const current = await readTestSteps(tx, key.expertId, scope);
    for (const target of current
      .filter(({ step }) => locked.has(step.id))
      .sort((a, b) => a.position - b.position)) {
      await reconcileStep(tx, target, key, candidate, assessment.kind, clock);
    }
    if (applicationIds.length === 0) return;
    const participantIds = new Set(participants.map(({ step }) => step.id));
    const following = await readTestSteps(tx, key.expertId, { applicationIds });
    for (const target of following) {
      if (
        !participantIds.has(target.step.id) ||
        target.step.status !== 'locked' ||
        !isOpenTestPhase(target.applicationStatus, target.kind) ||
        !current.some(
          (prior) =>
            prior.step.applicationId === target.step.applicationId &&
            prior.kind === target.kind &&
            prior.position < target.position,
        )
      )
        continue;
      if (await canUnlock(tx, target, key.expertId, clock)) {
        await tx
          .update(applicationSteps)
          .set({ status: 'available' })
          .where(eq(applicationSteps.id, target.step.id));
      }
    }
  });
}
