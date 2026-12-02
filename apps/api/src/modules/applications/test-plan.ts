import {
  assessmentTimestampText,
  expertStepResults,
  readAssessmentResultCandidate,
  type TestStepKind,
  type Tx,
} from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import {
  chooseTestStepState,
  hasCurrentTestPrerequisites,
  isOpenTestPhase,
  isTestStep,
  readNewestStepAttempt,
  readTestSteps,
  type TestStepState,
} from '../../core/steps.js';

export type TestStep = Awaited<ReturnType<typeof readTestSteps>>[number];
export type TestKey = { expertId: string; assessmentId: string; kind: TestStepKind };
export type TestCandidate = Awaited<ReturnType<typeof readAssessmentResultCandidate>>;

/** What a test step should be now, and what decided it. */
export interface PlannedTest {
  target: TestStep;
  key: TestKey;
  /** This step's newest attempt that is not voided. */
  sitting: Awaited<ReturnType<typeof readNewestStepAttempt>>;
  /** The expert's newest decision for this test, from any application. */
  candidate: TestCandidate;
  state: TestStepState;
}

/** The test this step asks for. Null if its state must stay as it is. */
export function openTestKey({ step, kind, assessmentId, applicationStatus }: TestStep) {
  if (!isTestStep(kind) || assessmentId === null) return null;
  if (!isOpenTestPhase(applicationStatus, kind) || step.status === 'waived') return null;
  return { assessmentId, kind };
}

/**
 * Works out one step without saving it. `planned` holds the new states of
 * earlier steps. Without it, their saved states are used. Null means the step
 * must stay as it is.
 */
export async function planTestStep(
  tx: Tx,
  target: TestStep,
  expertId: string,
  clock: string,
  options: {
    candidate?: TestCandidate;
    planned?: ReadonlyMap<string, TestStepState>;
  } = {},
): Promise<PlannedTest | null> {
  const open = openTestKey(target);
  if (open === null) return null;
  const key = { expertId, ...open };
  const candidate =
    options.candidate === undefined
      ? await readAssessmentResultCandidate(tx, key)
      : options.candidate;
  const sitting = await readNewestStepAttempt(tx, target.step.id, key.assessmentId);
  const unlocked = await hasCurrentTestPrerequisites(tx, target, expertId, clock, options.planned);
  const state = chooseTestStepState(sitting, candidate, clock, unlocked);
  return { target, key, sitting, candidate, state };
}

/**
 * True if the shared saved result is not the newest decision yet, so the
 * reconcile job still has to save it. They must match exactly, including their
 * times. A result that has only expired still matches, so it is not updating.
 */
export async function isResultUpdating(
  tx: Tx,
  { key, candidate }: Pick<PlannedTest, 'key' | 'candidate'>,
): Promise<boolean> {
  const [saved] = await tx
    .select({
      status: expertStepResults.status,
      score: expertStepResults.score,
      attemptId: expertStepResults.sourceAttemptId,
      baselineId: expertStepResults.sourceBaselineId,
      decidedAt: assessmentTimestampText<string>(expertStepResults.decidedAt),
      expiresAt: assessmentTimestampText<string | null>(expertStepResults.expiresAt),
    })
    .from(expertStepResults)
    .where(
      and(
        eq(expertStepResults.expertId, key.expertId),
        eq(expertStepResults.assessmentId, key.assessmentId),
        eq(expertStepResults.kind, key.kind),
      ),
    );
  if (candidate === null || saved === undefined) return candidate !== null || saved !== undefined;
  const { kind, id } = candidate.source;
  return (
    saved.attemptId !== (kind === 'attempt' ? id : null) ||
    saved.baselineId !== (kind === 'baseline' ? id : null) ||
    saved.status !== candidate.status ||
    saved.score !== candidate.score ||
    saved.decidedAt !== candidate.decidedAt ||
    saved.expiresAt !== candidate.expiresAt
  );
}

/**
 * Works out what an application's open test steps should be now, in order,
 * from the saved attempts and decisions. It only reads. Pages show this plan,
 * and `refreshApplicationTests` saves it, so they follow the same rules. CV
 * and details steps are used as they were saved.
 *
 * Make a new plan whenever a step could have changed. A page reads it in one
 * snapshot. A caller that will save it holds the locks that the refresh needs.
 */
export async function planTestSteps(
  tx: Tx,
  input: { expertId: string; applicationId: string; clock: string },
): Promise<PlannedTest[]> {
  const { expertId, applicationId, clock } = input;
  const targets = await readTestSteps(tx, expertId, { applicationIds: [applicationId] });
  const planned = new Map<string, TestStepState>();
  const plan: PlannedTest[] = [];
  for (const target of targets.sort((a, b) => a.position - b.position)) {
    const next = await planTestStep(tx, target, expertId, clock, { planned });
    if (next === null) continue;
    planned.set(target.step.id, next.state);
    plan.push(next);
  }
  return plan;
}
