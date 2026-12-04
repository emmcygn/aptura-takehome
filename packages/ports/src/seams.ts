import type { StepKind } from '@aptura/db';

export type RankReason = { label: string; detail: string; weight: number };

/** Implemented by the matching strand; `score` is 0..100. */
export interface MatchingService {
  rank(a: {
    projectId: string;
    limit?: number;
    /** Include people still moving through a project pipeline; callers must apply their own link rules. */
    includePipeline?: boolean;
  }): Promise<{ expertId: string; score: number; reasons: RankReason[] }[]>;
}

/** Implemented once per onboarding step kind; `start` returns where to send the expert. */
export interface StepRunner {
  readonly kind: StepKind;
  start(a: { applicationStepId: string; expertId: string }): Promise<{ url: string }>;
}
