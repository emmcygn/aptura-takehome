import {
  projectConsents,
  projects,
  projectStaffingState,
  projectTestRequirements,
  assessmentResults,
  assessmentTimestampText,
  applications,
  jobs,
  jobSteps,
  offers,
  readAssessmentResultCandidate,
  type Db,
  type ProjectConsent,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { currentDecision } from '../steps.js';

export interface ProjectCounters {
  consentGeneration: number;
  requirementsRevision: number;
  capacityRevision: number;
}

/** A project with no saved row is still on its first revision of everything. */
export async function readProjectCounters(
  tx: Db | Tx,
  projectId: string,
): Promise<ProjectCounters> {
  const [saved] = await tx
    .select({
      consentGeneration: projectStaffingState.consentGeneration,
      requirementsRevision: projectStaffingState.requirementsRevision,
      capacityRevision: projectStaffingState.capacityRevision,
    })
    .from(projectStaffingState)
    .where(eq(projectStaffingState.projectId, projectId));
  return saved ?? { consentGeneration: 1, requirementsRevision: 1, capacityRevision: 1 };
}

/**
 * The expert's agreement to a project, if it can still be used now. It is
 * unusable once it expires or its start date passes. Pausing the project or
 * changing its tests also makes it unusable, even after the project reopens.
 *
 * Pass `applicationId` when the agreement must come from an offer on that
 * application. Agreeing to another application's offer does not count.
 *
 * Takes no locks. Before relying on this for a write, hold the expert's user
 * row, then the project (`FOR SHARE` or stronger).
 */
export async function readUsableConsent(
  tx: Db | Tx,
  input: {
    expertId: string;
    projectId: string;
    applicationId?: string;
    /** From `readDecisionClock`. Uses the database time now if left out. */
    clock?: string | undefined;
  },
): Promise<ProjectConsent | null> {
  const now = input.clock === undefined ? sql`clock_timestamp()` : sql`${input.clock}::timestamptz`;
  const [row] = await tx
    .select({ consent: projectConsents })
    .from(projectConsents)
    .innerJoin(projects, eq(projects.id, projectConsents.projectId))
    .leftJoin(projectStaffingState, eq(projectStaffingState.projectId, projects.id))
    .leftJoin(offers, eq(offers.id, projectConsents.offerId))
    .where(
      and(
        input.applicationId === undefined
          ? undefined
          : eq(offers.applicationId, input.applicationId),
        eq(projectConsents.expertId, input.expertId),
        eq(projectConsents.projectId, input.projectId),
        eq(projectConsents.status, 'active'),
        eq(projects.status, 'active'),
        sql`${projectConsents.expiresAt} > ${now}`,
        sql`(${projectConsents.startsOn} IS NULL
          OR ${projectConsents.startsOn} >= (${now} AT TIME ZONE 'UTC')::date)`,
        sql`${projectConsents.consentGeneration} = coalesce(${projectStaffingState.consentGeneration}, 1)`,
        sql`${projectConsents.requirementsRevision} = coalesce(${projectStaffingState.requirementsRevision}, 1)`,
      ),
    );
  return row?.consent ?? null;
}

/**
 * The tests needed to join a project: those on the application's own job, if
 * it is for this project, and those on the project. Sorted and without repeats.
 */
export async function readRequiredProjectTests(
  tx: Db | Tx,
  input: { projectId: string; applicationId: string | null },
): Promise<readonly string[]> {
  const onProject = await tx
    .select({ id: projectTestRequirements.assessmentId })
    .from(projectTestRequirements)
    .where(eq(projectTestRequirements.projectId, input.projectId));
  const onJob =
    input.applicationId === null
      ? []
      : await tx
          .select({ id: jobSteps.assessmentId })
          .from(applications)
          .innerJoin(jobs, eq(jobs.id, applications.jobId))
          .innerJoin(jobSteps, eq(jobSteps.jobId, jobs.id))
          .where(
            and(
              eq(applications.id, input.applicationId),
              eq(jobs.projectId, input.projectId),
              eq(jobSteps.kind, 'project_test'),
              isNotNull(jobSteps.assessmentId),
            ),
          )
          .orderBy(asc(jobSteps.position));
  return [
    ...new Set([...onProject, ...onJob].flatMap(({ id }) => (id === null ? [] : [id]))),
  ].sort();
}

/**
 * The exact database time, as text. Read it once, after taking locks, and use
 * it for every expiry check in the same decision.
 */
export async function readDecisionClock(tx: Db | Tx): Promise<string> {
  const [time] = await tx.execute<{ clock: string }>(
    sql`SELECT ${assessmentTimestampText(sql`clock_timestamp()`)} AS clock`,
  );
  if (time === undefined) throw new Error('The database clock is unavailable');
  return time.clock;
}

/**
 * The clock as a date, rounded up to the next millisecond. Rounding down could
 * hide a result saved in the same millisecond. Rounding up can only end a
 * result up to a millisecond early, so an expired one never counts.
 */
function roundUp(clock: string): Date {
  const floor = new Date(clock);
  return clock.slice(-4, -1) === '000' ? floor : new Date(floor.getTime() + 1);
}

type ProjectTestsInput = {
  expertId: string;
  projectId: string;
  applicationId: string | null;
  /** From `readDecisionClock`. Read here if left out. */
  clock?: string | undefined;
};

/**
 * - `passed`: the newest decision is a current pass, and the saved result has it
 * - `updating`: the newest decision and the saved result disagree about the
 *   pass, or have different sources. The queued reconcile job fixes this.
 * - `missing`: neither has a current pass
 */
export interface ProjectTestState {
  assessmentId: string;
  state: 'passed' | 'updating' | 'missing';
}

/**
 * Checks each required test against its newest decision, because a saved
 * result only matches its own source and can be older. Only `passed` counts.
 *
 * Takes no locks. Before relying on this for a write, hold the expert's user
 * row in a mode that blocks `FOR NO KEY UPDATE`.
 */
export async function readProjectTestStates(
  tx: Db | Tx,
  input: ProjectTestsInput,
): Promise<readonly ProjectTestState[]> {
  const required = await readRequiredProjectTests(tx, input);
  if (required.length === 0) return [];
  const clock = input.clock ?? (await readDecisionClock(tx));
  const saved = await assessmentResults.getCurrent(tx, {
    expertIds: [input.expertId],
    assessmentIds: required,
    asOf: roundUp(clock),
  });
  const savedPasses = new Map(
    saved
      .filter(({ kind, status }) => kind === 'project_test' && status === 'passed')
      .map(({ assessmentId, source }) => [assessmentId, source]),
  );
  const states: ProjectTestState[] = [];
  for (const assessmentId of required) {
    const newest = await readAssessmentResultCandidate(tx, {
      expertId: input.expertId,
      assessmentId,
      kind: 'project_test',
    });
    const newestPass =
      newest?.status === 'passed' && currentDecision(newest.decidedAt, newest.expiresAt, clock)
        ? newest.source
        : undefined;
    const savedPass = savedPasses.get(assessmentId);
    const agree = newestPass?.kind === savedPass?.kind && newestPass?.id === savedPass?.id;
    states.push({
      assessmentId,
      state: !agree ? 'updating' : newestPass === undefined ? 'missing' : 'passed',
    });
  }
  return states;
}

/** Required tests that can't be counted now, including any still updating. */
export async function readMissingProjectTests(
  tx: Db | Tx,
  input: ProjectTestsInput,
): Promise<readonly string[]> {
  const states = await readProjectTestStates(tx, input);
  return states.filter(({ state }) => state !== 'passed').map(({ assessmentId }) => assessmentId);
}
