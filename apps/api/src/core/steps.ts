import {
  applications,
  applicationSteps,
  assessmentAttempts,
  assessmentTimestampText,
  assessmentVersions,
  assessments,
  expertProfiles,
  jobSteps,
  jobs,
  newId,
  projects,
  readAssessmentResultCandidate,
  users,
  type ApplicationStatus,
  type ApplicationStepState,
  type ResultSource,
  type StepKind,
  type StepResultStatus,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm';

import { enqueueInTx } from './jobs/outbox.js';

export function queueAttemptChange(tx: Tx, attemptId: string, delaySeconds = 0) {
  return enqueueInTx(
    tx,
    'pipeline.reconcile_attempt',
    { attemptId },
    {
      dedupeKey: `attempt-change:${newId()}`,
      delaySeconds,
    },
  );
}

export async function lockAttemptExpert(tx: Tx, expertId: string) {
  const [owner] = await tx
    .select({
      role: users.role,
      status: users.status,
      anonymizedAt: users.anonymizedAt,
    })
    .from(users)
    .where(eq(users.id, expertId))
    .for('no key update');
  return owner?.role === 'expert' ? owner : null;
}

export function isTestStep(kind: StepKind): kind is 'assessment' | 'project_test' {
  return kind === 'assessment' || kind === 'project_test';
}

const openTestPhases = {
  assessment: ['submitted', 'in_assessment'],
  project_test: ['onboarding'],
} satisfies Record<'assessment' | 'project_test', ApplicationStatus[]>;

export function isOpenTestPhase(status: ApplicationStatus, kind: StepKind): boolean {
  if (!isTestStep(kind)) return false;
  const phases: readonly ApplicationStatus[] = openTestPhases[kind];
  return phases.includes(status);
}

export function readTestSteps(
  tx: Tx,
  expertId: string,
  scope:
    | { stepId: string }
    | {
        applicationIds: readonly string[];
        includePrerequisites?: boolean;
        openPhase?: 'assessment' | 'project_test';
      }
    | {
        assessmentId: string;
        kind: 'assessment' | 'project_test';
      },
) {
  return tx
    .select({
      step: applicationSteps,
      applicationStatus: applications.status,
      assessmentId: jobSteps.assessmentId,
      kind: jobSteps.kind,
      position: jobSteps.position,
      projectId: jobs.projectId,
    })
    .from(applicationSteps)
    .innerJoin(applications, eq(applications.id, applicationSteps.applicationId))
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(
      and(
        eq(applications.expertId, expertId),
        'stepId' in scope
          ? eq(applicationSteps.id, scope.stepId)
          : 'applicationIds' in scope
            ? and(
                inArray(applicationSteps.applicationId, scope.applicationIds),
                scope.openPhase === undefined
                  ? undefined
                  : inArray(applications.status, openTestPhases[scope.openPhase]),
                scope.includePrerequisites
                  ? undefined
                  : inArray(jobSteps.kind, ['assessment', 'project_test']),
              )
            : and(
                eq(jobSteps.assessmentId, scope.assessmentId),
                eq(jobSteps.kind, scope.kind),
                inArray(applications.status, openTestPhases[scope.kind]),
              ),
      ),
    )
    .orderBy(asc(applicationSteps.id));
}

type TestStep = Awaited<ReturnType<typeof readTestSteps>>[number];

/**
 * The user is already locked. Applications are locked before steps because the
 * phase can change independently of attempts. Other rows are FK parents.
 *
 * `holdProjects` locks the projects and jobs `FOR SHARE` instead. Use it when a
 * decision depends on them: it stops a project's status and a job's project
 * link from changing until commit.
 */
export async function lockTestStepParents(
  tx: Tx,
  expertId: string,
  subjectSteps: readonly TestStep[],
  options: {
    assessmentIds: readonly string[];
    versionIds?: readonly string[];
    projectIds?: readonly string[];
    applicationIds?: readonly string[];
    stabilizeOrder?: boolean;
    holdProjects?: boolean;
  },
) {
  const parentLock = options.holdProjects ? 'share' : 'key share';
  const projectIds = [
    ...new Set([
      ...(options.projectIds ?? []),
      ...subjectSteps.flatMap(({ projectId }) => (projectId === null ? [] : [projectId])),
    ]),
  ];
  if (projectIds.length)
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .orderBy(asc(projects.id))
      .for(parentLock);
  if (subjectSteps.length)
    await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        inArray(
          jobs.id,
          subjectSteps.map(({ step }) => step.jobId),
        ),
      )
      .orderBy(asc(jobs.id))
      .for(parentLock);
  if (options.assessmentIds.length)
    await tx
      .select({ id: assessments.id })
      .from(assessments)
      .where(inArray(assessments.id, options.assessmentIds))
      .orderBy(asc(assessments.id))
      .for('share');
  if (options.versionIds?.length)
    await tx
      .select({ id: assessmentVersions.id })
      .from(assessmentVersions)
      .where(inArray(assessmentVersions.id, options.versionIds))
      .orderBy(asc(assessmentVersions.id))
      .for('key share');
  if (subjectSteps.length)
    await tx
      .select({ id: jobSteps.id })
      .from(jobSteps)
      .where(
        inArray(
          jobSteps.id,
          subjectSteps.map(({ step }) => step.jobStepId),
        ),
      )
      .orderBy(asc(jobSteps.id))
      .for(options.stabilizeOrder ? 'share' : 'key share');
  await tx
    .select({ id: expertProfiles.userId })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId))
    .for('key share');
  const applicationIds = [
    ...new Set([
      ...(options.applicationIds ?? []),
      ...subjectSteps.map(({ step }) => step.applicationId),
    ]),
  ];
  if (applicationIds.length)
    await tx
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.expertId, expertId), inArray(applications.id, applicationIds)))
      .orderBy(asc(applications.id))
      .for('no key update');
  if (subjectSteps.length) {
    await tx
      .select({ id: applicationSteps.id })
      .from(applicationSteps)
      .where(
        inArray(
          applicationSteps.id,
          subjectSteps.map(({ step }) => step.id),
        ),
      )
      .orderBy(asc(applicationSteps.id))
      .for('no key update');
  }
}

/** Project tests belong to onboarding, even when they appear earlier on a listing. */
export function readTestPrerequisites(tx: Tx, target: TestStep) {
  const phaseKinds: StepKind[] =
    target.kind === 'project_test'
      ? ['identity', 'contract', 'project_test']
      : ['cv', 'details', 'assessment'];
  return tx
    .select({ step: applicationSteps, kind: jobSteps.kind, assessmentId: jobSteps.assessmentId })
    .from(applicationSteps)
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(
      and(
        eq(applicationSteps.applicationId, target.step.applicationId),
        lt(jobSteps.position, target.position),
        inArray(jobSteps.kind, phaseKinds),
      ),
    );
}

type Attempt = { id: string; startedAt: string } & (
  | { state: 'open' | 'no_result' }
  | { state: 'waiting'; submittedAt: string | null }
  | {
      state: 'decided';
      passed: boolean;
      score: number | null;
      submittedAt: string | null;
      decidedAt: string;
      expiresAt: string | null;
    }
);

type Candidate = {
  source: ResultSource;
  status: StepResultStatus;
  score: number | null;
  decidedAt: string;
  expiresAt: string | null;
};

export interface TestStepState {
  status: ApplicationStepState;
  carriedOver: boolean;
  resultAttemptId: string | null;
  resultBaselineId: string | null;
  score: number | null;
  startedAt: string | null;
  submittedAt: string | null;
  completedAt: string | null;
}

export function currentDecision(
  decidedAt: string,
  expiresAt: string | null,
  asOf: string,
): boolean {
  return decidedAt <= asOf && (expiresAt === null || expiresAt > asOf);
}

/** Clocks here use fixed-width UTC text to preserve PostgreSQL's microseconds. */
export function chooseTestStepState(
  attempt: Attempt | null,
  candidate: Candidate | null,
  asOf: string,
  unlocked: boolean,
): TestStepState {
  const empty: TestStepState = {
    status: unlocked ? 'available' : 'locked',
    carriedOver: false,
    resultAttemptId: null,
    resultBaselineId: null,
    score: null,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
  };
  if (!unlocked) return empty;
  if (
    candidate?.status === 'passed' &&
    currentDecision(candidate.decidedAt, candidate.expiresAt, asOf) &&
    !(candidate.source.kind === 'attempt' && candidate.source.id === attempt?.id) &&
    (attempt === null ||
      candidate.decidedAt > (attempt.state === 'decided' ? attempt.decidedAt : attempt.startedAt))
  ) {
    return {
      ...empty,
      status: 'passed',
      carriedOver: true,
      resultAttemptId: candidate.source.kind === 'attempt' ? candidate.source.id : null,
      resultBaselineId: candidate.source.kind === 'baseline' ? candidate.source.id : null,
      score: candidate.score,
      completedAt: candidate.decidedAt,
    };
  }
  if (attempt === null || attempt.state === 'no_result') return empty;
  if (attempt.state === 'open') {
    return { ...empty, status: 'in_progress', startedAt: attempt.startedAt };
  }
  if (attempt.state === 'waiting') {
    return {
      ...empty,
      status: 'in_progress',
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
    };
  }
  if (attempt.state === 'decided' && currentDecision(attempt.decidedAt, attempt.expiresAt, asOf)) {
    // A newer pass from another source replaced this one and has expired.
    // Don't go back to the older pass: no job runs when a pass expires, and
    // ops never counts a pass that isn't the newest decision. A tie counts as
    // newer, because the candidate is already the newest decision.
    if (
      attempt.passed &&
      candidate?.status === 'passed' &&
      !(candidate.source.kind === 'attempt' && candidate.source.id === attempt.id) &&
      candidate.decidedAt >= attempt.decidedAt &&
      candidate.expiresAt !== null &&
      candidate.expiresAt <= asOf
    ) {
      return empty;
    }
    return {
      ...empty,
      status: attempt.passed ? 'passed' : 'failed',
      startedAt: attempt.startedAt,
      submittedAt: attempt.submittedAt,
      completedAt: attempt.decidedAt,
      resultAttemptId: attempt.id,
      score: attempt.score,
    };
  }
  return empty;
}

export async function readNewestStepAttempt(tx: Tx, stepId: string, assessmentId: string) {
  const [row] = await tx
    .select({
      id: assessmentAttempts.id,
      status: assessmentAttempts.status,
      passed: assessmentAttempts.passed,
      score: assessmentAttempts.finalScore,
      startedAt: assessmentTimestampText<string>(assessmentAttempts.startedAt),
      submittedAt: assessmentTimestampText<string | null>(assessmentAttempts.submittedAt),
      decidedAt: assessmentTimestampText<string | null>(assessmentAttempts.gradedAt),
      expiresAt: assessmentTimestampText<string | null>(sql`
      CASE WHEN ${assessmentAttempts.passed} THEN
        ((${assessmentAttempts.gradedAt} AT TIME ZONE 'UTC') + make_interval(days => ${assessmentVersions.resultValidDays}))
          AT TIME ZONE 'UTC'
      END
    `),
    })
    .from(assessmentAttempts)
    .innerJoin(
      assessmentVersions,
      eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
    )
    .where(
      and(
        eq(assessmentAttempts.applicationStepId, stepId),
        eq(assessmentAttempts.assessmentId, assessmentId),
        ne(assessmentAttempts.status, 'voided'),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);
  if (row === undefined) return null;
  const { id, startedAt, submittedAt, decidedAt, expiresAt, passed, score } = row;
  if (
    (row.status === 'graded' || row.status === 'expired') &&
    decidedAt !== null &&
    passed !== null
  ) {
    return {
      id,
      startedAt,
      submittedAt,
      decidedAt,
      expiresAt,
      passed,
      score,
      state: 'decided' as const,
    };
  }
  if (row.status === 'submitted') return { id, startedAt, submittedAt, state: 'waiting' as const };
  return {
    id,
    startedAt,
    state: row.status === 'in_progress' ? ('open' as const) : ('no_result' as const),
  };
}

/**
 * A saved prerequisite must still match the pass this step would select today.
 *
 * `planned` holds states for earlier steps that are worked out but not saved
 * yet, by step ID. They replace the saved states of open test steps. Waived
 * steps, other kinds of step and closed phases always use what is saved.
 */
export async function hasCurrentTestPrerequisites(
  tx: Tx,
  target: TestStep,
  expertId: string,
  clock: string,
  planned?: ReadonlyMap<string, TestStepState>,
): Promise<boolean> {
  for (const { step, kind, assessmentId } of await readTestPrerequisites(tx, target)) {
    if (step.status === 'waived') continue;
    const replaceable =
      isTestStep(kind) && assessmentId !== null && isOpenTestPhase(target.applicationStatus, kind);
    const earlier = (replaceable ? planned?.get(step.id) : undefined) ?? step;
    if (earlier.status !== 'passed') return false;
    if (!isTestStep(kind) || assessmentId === null) continue;
    const sitting = await readNewestStepAttempt(tx, step.id, assessmentId);
    const candidate = await readAssessmentResultCandidate(tx, { expertId, assessmentId, kind });
    const selected = chooseTestStepState(sitting, candidate, clock, true);
    if (
      selected.status !== 'passed' ||
      selected.resultAttemptId !== earlier.resultAttemptId ||
      selected.resultBaselineId !== earlier.resultBaselineId
    )
      return false;
  }
  return true;
}
