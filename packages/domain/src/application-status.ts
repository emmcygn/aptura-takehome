import type { ApplicationStatus, StepKind } from '@aptura/db';
import type { StepState } from './steps.js';

/**
 * Every allowed status change, as data. Read it row by row: "from X you may go to ...".
 *
 * Happy path: draft > submitted > in_assessment > passed > offered > onboarding > ready > staffed.
 * - submitted > passed: allowed when the job has no assessment steps.
 * - declined: ops decision from submitted / in_assessment / passed; the expert's choice from offered.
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
  onboarding: ['ready', 'withdrawn'],
  ready: ['staffed', 'withdrawn'],
  staffed: ['ready'],
  declined: [],
  withdrawn: [],
};

export function canTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export type StatusStep = { kind: StepKind; state: StepState };

/**
 * The status the system moves an application to on its own. Human decisions (pass, decline,
 * offer, staff) are never returned here; those go through `canTransition`.
 * - submitted > in_assessment: the job has an assessment step.
 * - onboarding > ready: every step is passed or waived.
 * Otherwise the current status comes back unchanged.
 */
export function nextStatus(
  app: { status: ApplicationStatus },
  steps: readonly StatusStep[],
): ApplicationStatus {
  if (app.status === 'submitted' && steps.some((s) => s.kind === 'assessment')) {
    return 'in_assessment';
  }
  if (
    app.status === 'onboarding' &&
    steps.every((s) => s.state === 'passed' || s.state === 'waived')
  ) {
    return 'ready';
  }
  return app.status;
}
