import type { ApplicationStatus, StepKind } from '@aptura/db';

/**
 * The points one application can be moved back to, earliest first. Each one is
 * what the app itself saves at that point of the demo journey in docs/demo-run.md.
 */
export const STAGES = [
  /** Signed up, no application for the job. */
  'start',
  /** Application started, not submitted. */
  'draft',
  /** Submitted, no quiz attempt yet. */
  'in_assessment',
  /** A quiz attempt was started or handed in. Waiting for ops. */
  'assessed',
  /** Ops passed it. No offer yet. */
  'passed',
  /** Offer sent, not answered. */
  'offered',
  /** Offer accepted. Identity check not done. */
  'onboarding',
  /** Identity check done. Contract not signed. */
  'identity',
  /** Contract signed. Not on a project. */
  'ready',
  /** On a project. */
  'staffed',
] as const;
export type Stage = (typeof STAGES)[number];

/** Where an application is. Declined and withdrawn are side exits, not stages. */
export type Position = Stage | 'declined' | 'withdrawn';

export const isStage = (value: string): value is Stage =>
  (STAGES as readonly string[]).includes(value);
export const stageIndex = (stage: Stage): number => STAGES.indexOf(stage);

export const isTestKind = (kind: StepKind): boolean =>
  kind === 'assessment' || kind === 'project_test';
export const isOnboardingKind = (kind: StepKind): boolean =>
  kind === 'identity' || kind === 'contract';
/** CV and details: done when the application is submitted. */
export const isSubmitKind = (kind: StepKind): boolean =>
  !isTestKind(kind) && !isOnboardingKind(kind);

/** Stages that mean something for a job with these steps. */
export function stagesFor(kinds: readonly StepKind[]): Stage[] {
  return STAGES.filter(
    (stage) =>
      (stage !== 'assessed' || kinds.some(isTestKind)) &&
      (stage !== 'identity' || kinds.includes('identity')),
  );
}

/** The application status for each stage. */
export function statusFor(
  stage: Exclude<Stage, 'start'>,
  kinds: readonly StepKind[],
): ApplicationStatus {
  switch (stage) {
    case 'draft':
      return 'draft';
    case 'in_assessment':
      return kinds.some(isTestKind) ? 'in_assessment' : 'submitted';
    case 'assessed':
      return 'in_assessment';
    case 'identity':
      return 'onboarding';
    default:
      return stage;
  }
}
