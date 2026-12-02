import type { ApplicationStatus, ApplicationStepState, StepKind } from '@aptura/db';

/*
 * Each kind of step can only be worked on in its own phase. Earlier, it is
 * locked. Later, it keeps the state it had when the phase ended. Project tests
 * wait for onboarding, because they need an accepted offer for the project.
 */

export type StepPhase = 'apply' | 'assess' | 'onboard';

const PHASES = {
  cv: 'apply',
  details: 'apply',
  assessment: 'assess',
  project_test: 'onboard',
  identity: 'onboard',
  contract: 'onboard',
} as const satisfies Record<StepKind, StepPhase>;

const OPEN_PHASES = {
  draft: 'apply',
  submitted: 'assess',
  in_assessment: 'assess',
  passed: null,
  offered: null,
  onboarding: 'onboard',
  ready: null,
  staffed: null,
  declined: null,
  withdrawn: null,
} as const satisfies Record<ApplicationStatus, StepPhase | null>;

const ORDER: readonly StepPhase[] = ['apply', 'assess', 'onboard'];

/** The last phase that has finished, or null when none has. */
const FINISHED: Record<ApplicationStatus, StepPhase | null> = {
  draft: null,
  submitted: 'apply',
  in_assessment: 'apply',
  passed: 'assess',
  offered: 'assess',
  onboarding: 'assess',
  ready: 'onboard',
  staffed: 'onboard',
  declined: 'onboard',
  withdrawn: 'onboard',
};

export function phaseOf(kind: StepKind): StepPhase {
  return PHASES[kind];
}

export function openPhase(status: ApplicationStatus): StepPhase | null {
  return OPEN_PHASES[status];
}

/** A frozen step keeps its history, whatever happens to the proof behind it. */
export function isFrozen(status: ApplicationStatus, kind: StepKind): boolean {
  const finished = FINISHED[status];
  return finished !== null && ORDER.indexOf(phaseOf(kind)) <= ORDER.indexOf(finished);
}

/** The state to show. A step that cannot be worked on yet is locked. */
export function visibleState(
  status: ApplicationStatus,
  kind: StepKind,
  state: ApplicationStepState,
): ApplicationStepState {
  const canWork = openPhase(status) === phaseOf(kind);
  return !canWork && (state === 'available' || state === 'in_progress') ? 'locked' : state;
}
