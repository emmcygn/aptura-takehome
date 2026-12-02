import type { RankReason } from '@aptura/ports';
import type { Requirement } from '../requirements.js';

/*
 * What the matching pages receive. Every response lists its fields here, so
 * nothing internal can be returned by accident.
 */

export type MatchGroupName = 'ranked' | 'needs_checking' | 'excluded';
export type MatchCheckState = 'pass' | 'fail' | 'unknown';

export interface MatchCheckView {
  key: string;
  state: MatchCheckState;
  /** Plain words, such as "Only 5 hours a week are free". */
  label: string;
}

export interface MatchPartView {
  key: 'skills' | 'domains' | 'experience' | 'past_scores' | 'past_projects';
  label: string;
  /** Points add up exactly to the score. Null when the part does not apply to this project. */
  points: number | null;
  maxPoints: number | null;
}

export interface MatchRow {
  expertId: string;
  name: string;
  /** 1 for the best match in this group. */
  position: number;
  score: number;
  parts: MatchPartView[];
  /** Each reason's weight is the points it added. A gap has a weight of 0. */
  reasons: RankReason[];
  checks: MatchCheckView[];
  /** Null when we cannot tell. */
  freeHours: number | null;
  /** False when their application has not finished onboarding. */
  onboarded: boolean;
  /** What the expert told us about when they can work (`expert_availability`). */
  availability: {
    status: 'available' | 'unavailable' | 'outside_window';
    returnsOn: string | null;
    weeklyHours: number | null;
  };
}

export interface MatchPage {
  project: { id: string; name: string };
  rules: MatchRulesView;
  asOf: string;
  matchVersion: string;
  counts: Record<MatchGroupName, number>;
  rows: MatchRow[];
  nextCursor: string | null;
}

export interface MatchRulesView {
  projectId: string;
  items: Requirement[];
  /** `project`: no rules are saved, so these come from the project's own tags. */
  source: 'saved' | 'project';
  /** 0 when no rules are saved. Send it back when saving. */
  revision: number;
  /**
   * How many of the project's own tags aren't used, because they aren't known
   * work terms. Always 0 for saved rules, because none is ever left out.
   */
  ignored: number;
}
