import type { Requirement, YearsTarget } from '../requirements.js';
import type { Sourced, SourcedTag } from '../types.js';

export type StintOutcome = 'completed' | 'project_ended' | 'active' | 'performance';

export interface ProjectStint {
  assignmentId: string;
  projectId: string;
  /** ISO lifecycle time. */
  at: string;
  outcome: StintOutcome;
  skills: string[];
  domains: string[];
}

export interface MatchResultFact {
  resultId: string;
  assessmentId: string;
  kind: 'assessment' | 'project_test';
  status: 'passed' | 'failed';
  score: number | null;
  decidedAt: string;
}

/** The expert's quality tier in force, from their newest reviewed assignment. Ops only. */
export interface QualityFact {
  tier: 'restaff_priority' | 'eligible' | 'needs_review' | 'do_not_restaff' | 'provisional';
  projectName: string;
  /** 0–100. */
  composite: number;
  tasks: number;
}

export interface ExpertFacts {
  expertId: string;
  accountActive: boolean;
  poolActive: boolean;
  assignedHere: boolean;
  onboarded: boolean;
  weeklyHours: number | null;
  assignedHours: readonly (number | null)[];
  skills: SourcedTag[];
  domains: SourcedTag[];
  years: Sourced<number> | null;
  results: MatchResultFact[];
  stints: ProjectStint[];
  /** Absent or null: never reviewed, so no effect. */
  quality?: QualityFact | null;
}

export interface ProjectFacts {
  projectId: string;
  requirements: (Requirement | YearsTarget)[];
  assessmentIds: string[];
}
