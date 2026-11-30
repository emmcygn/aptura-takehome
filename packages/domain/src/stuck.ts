import type { ApplicationStatus, StepKind } from '@aptura/db';
import type { StepState } from './steps.js';

export type WaitingOn = 'expert' | 'ops' | 'system';

/** A step as seen by the stuck check. `awaiting` says who must act next when it is not the expert. */
export type StuckStep = {
  kind: StepKind;
  state: StepState;
  awaiting?: 'ops' | 'system' | null;
};

/** `since` is when the application entered its current status. */
export type StuckApplication = { status: ApplicationStatus; since: Date };

export type StuckReason = {
  /** The step that is holding things up, or null when the wait is on the application itself. */
  stepKind: StepKind | null;
  waitingOn: WaitingOn;
  ageHours: number;
};

const MS_PER_HOUR = 3_600_000;

/**
 * Who the application is waiting on right now, and for how long. Null when nothing is
 * waiting: terminal statuses (`declined`, `withdrawn`) and `staffed`.
 */
export function stuckReason(
  app: StuckApplication,
  steps: readonly StuckStep[],
  now: Date,
): StuckReason | null {
  const who = waitingOn(app.status, steps);
  if (who === null) return null;
  const ageHours = Math.max(0, Math.floor((now.getTime() - app.since.getTime()) / MS_PER_HOUR));
  return { stepKind: who.stepKind, waitingOn: who.waitingOn, ageHours };
}

function waitingOn(
  status: ApplicationStatus,
  steps: readonly StuckStep[],
): { stepKind: StepKind | null; waitingOn: WaitingOn } | null {
  switch (status) {
    case 'declined':
    case 'withdrawn':
    case 'staffed':
      return null;
    case 'passed':
    case 'ready':
      return { stepKind: null, waitingOn: 'ops' };
    case 'offered':
      return { stepKind: null, waitingOn: 'expert' };
    case 'draft':
    case 'submitted':
    case 'in_assessment':
    case 'onboarding': {
      const open = steps.find((s) => s.state !== 'passed' && s.state !== 'waived');
      if (open) return { stepKind: open.kind, waitingOn: stepOwner(open) };
      // Every step is done: the next move belongs to someone else.
      if (status === 'draft') return { stepKind: null, waitingOn: 'expert' }; // submit
      if (status === 'onboarding') return { stepKind: null, waitingOn: 'system' }; // mark ready
      return { stepKind: null, waitingOn: 'ops' }; // review and decide
    }
  }
}

function stepOwner(step: StuckStep): WaitingOn {
  if (step.awaiting) return step.awaiting;
  if (step.state === 'failed') return 'ops'; // a failed step needs a pass/decline decision
  return 'expert';
}
