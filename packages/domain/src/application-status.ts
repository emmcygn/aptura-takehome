import type { ApplicationStatus, StepKind } from '@aptura/db';
import type { StepState } from './steps.js';

/**
 * Every allowed status change, as data. Read it row by row: "from X you may go to ...".
 *
 * Happy path: draft > submitted > in_assessment > passed > offered > onboarding > ready > staffed.
 * - submitted > passed: the caller must first check that every assessment and project test step
 *   is finished. `canTransition` only sees statuses, so it can't check that.
 * - declined: ops decision from submitted / in_assessment / passed / onboarding;
 *   the expert's choice from offered.
 * - withdrawn: the expert, from any non-terminal status.
 * - staffed > ready: the expert was removed from a project.
 * - declined and withdrawn are terminal; staffed is terminal except for the edge above.
 */
export const TRANSITIONS: Readonly<Record<ApplicationStatus, readonly ApplicationStatus[]>> = {
  draft: ['submitted', 'withdrawn'],
  submitted: ['in_assessment', 'passed', 'declined', 'withdrawn'],
  in_assessment: ['passed', 'declined', 'withdrawn'],
  passed: ['offered', 'declined', 'withdrawn'],
  offered: ['onboarding', 'declined', 'withdrawn'],
  // When declining, the caller must save an expert-visible reason and cancel unfinished
  // onboarding tasks and unused consent in the same transaction as the status change.
  onboarding: ['ready', 'declined', 'withdrawn'],
  ready: ['staffed', 'withdrawn'],
  // Not withdrawable on purpose: a staffed expert leaves via project removal (staffed > ready), then may withdraw.
  staffed: ['ready'],
  declined: [],
  withdrawn: [],
};

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

const isDone = (s: StepState): boolean => s === 'passed' || s === 'waived';

export type StatusStep = { kind: StepKind; state: StepState };

/**
 * The status the system moves an application to on its own. Human decisions (pass, decline,
 * offer, staff) are never returned here; those go through `canTransition`.
 * - submitted > in_assessment: the job has an unfinished assessment or project test step.
 * - onboarding > ready: there are steps and every one is passed or waived.
 * Otherwise the current status comes back unchanged.
 */
export function nextStatus(
  app: { status: ApplicationStatus },
  steps: readonly StatusStep[],
): ApplicationStatus {
  if (
    app.status === 'submitted' &&
    steps.some((s) => (s.kind === 'assessment' || s.kind === 'project_test') && !isDone(s.state))
  ) {
    return 'in_assessment';
  }
  if (app.status === 'onboarding' && steps.length > 0 && steps.every((s) => isDone(s.state))) {
    return 'ready';
  }
  return app.status;
}
