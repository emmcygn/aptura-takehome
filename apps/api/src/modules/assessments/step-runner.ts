import type { StepRunner } from '@aptura/ports';
import { completeStubStep } from '../../core/steps.js';
import { retryableTransaction } from '../../core/transaction.js';
import type { SeamDeps } from '../../seams.js';

const KINDS = ['assessment', 'project_test'] as const;

/** The runners for `assessment` and `project_test` steps. */
export function createAssessmentRunners(deps: SeamDeps): StepRunner[] {
  return KINDS.map((kind) => ({ kind, start: (step) => passInstantly(deps, kind, step) }));
}

/**
 * STUB(strand-3): reports a pass with a score of 100 as soon as the step is
 * started. Starting a step that is already done reports nothing.
 */
async function passInstantly(
  { db, env }: SeamDeps,
  kind: (typeof KINDS)[number],
  step: { applicationStepId: string; expertId: string },
): Promise<{ url: string }> {
  await retryableTransaction(db, (tx) => completeStubStep(tx, { ...step, kind }));
  return { url: `${env.EXPERT_APP_URL.replace(/\/+$/, '')}/applications` };
}
