import type { StepKind } from '@aptura/db';

export type StepState = 'locked' | 'available' | 'in_progress' | 'passed' | 'failed' | 'waived';

export type JobStepInput = {
  id: string;
  position: number;
  kind: StepKind;
  assessmentId?: string | null;
};

/** A result the expert already earned on an earlier application. */
export type CarriedResult = {
  kind: StepKind;
  assessmentId?: string | null;
  passed: boolean;
  completedAt: Date;
  expiresAt: Date | null;
};

/** The state stored today for one step of this application. */
export type CurrentStep = { jobStepId: string; state: StepState };

export type ResolvedStep = { jobStepId: string; state: StepState; carriedOver: boolean };

/** These kinds point at a specific assessment, so a carried result must match its id too. */
const ASSESSMENT_BOUND: readonly StepKind[] = ['assessment', 'project_test'];

const isDone = (s: StepState): boolean => s === 'passed' || s === 'waived';

function sameTarget(step: JobStepInput, r: CarriedResult): boolean {
  if (r.kind !== step.kind) return false;
  if (ASSESSMENT_BOUND.includes(step.kind)) {
    return (r.assessmentId ?? null) === (step.assessmentId ?? null);
  }
  return true;
}

/** The newest result for this step decides: it must have passed and not be expired. */
function carriesOver(step: JobStepInput, results: readonly CarriedResult[], now: Date): boolean {
  let latest: CarriedResult | undefined;
  for (const r of results) {
    if (
      sameTarget(step, r) &&
      (!latest || r.completedAt.getTime() > latest.completedAt.getTime())
    ) {
      latest = r;
    }
  }
  if (!latest || !latest.passed) return false;
  return latest.expiresAt === null || latest.expiresAt.getTime() > now.getTime();
}

/**
 * Works out the state of every step of an application, ordered by position.
 * - A stored passed/waived state is kept as is (a waiver is never overwritten by a carried result).
 * - Otherwise, if the most recent matching carried result passed and has not expired, the step is
 *   `passed` with `carriedOver: true`.
 * - Steps unlock strictly in order: the first step that is not passed/waived is the current one
 *   (`in_progress` / `failed` if it already is, otherwise `available`); every later unfinished
 *   step is `locked`. Later steps that are already passed/waived stay as they are.
 */
export function resolveSteps(
  jobSteps: readonly JobStepInput[],
  carriedResults: readonly CarriedResult[],
  current: readonly CurrentStep[],
  now: Date,
): ResolvedStep[] {
  const stored = new Map(current.map((c) => [c.jobStepId, c.state]));
  let currentFound = false;

  return [...jobSteps]
    .sort((a, b) => a.position - b.position)
    .map((step): ResolvedStep => {
      const known = stored.get(step.id);
      if (known !== undefined && isDone(known)) {
        return { jobStepId: step.id, state: known, carriedOver: false };
      }
      if (carriesOver(step, carriedResults, now)) {
        return { jobStepId: step.id, state: 'passed', carriedOver: true };
      }
      if (currentFound) {
        return { jobStepId: step.id, state: 'locked', carriedOver: false };
      }
      currentFound = true;
      const state: StepState = known === 'in_progress' || known === 'failed' ? known : 'available';
      return { jobStepId: step.id, state, carriedOver: false };
    });
}
