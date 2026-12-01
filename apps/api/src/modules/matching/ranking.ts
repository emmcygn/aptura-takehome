import type { Db, Tx } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors/app-error.js';
import {
  checkEligibility,
  type CheckDetail,
  type MatchGroup,
} from '../../talent/match/eligibility.js';
import type { ProjectFacts } from '../../talent/match/facts.js';
import { shownMaximum } from '../../talent/match/numeric.js';
import { toReasons } from '../../talent/match/reasons.js';
import {
  compareMatches,
  createScorer,
  MATCH_VERSION,
  type MatchScore,
} from '../../talent/match/score.js';
import type { MatchCheckView, MatchPartView, MatchRow } from '../../talent/match/views.js';
import { credit, TAXONOMY_VERSION } from '../../talent/taxonomy/index.js';
import {
  FACTS_BATCH,
  loadCandidateIds,
  loadCandidates,
  loadRelevantAssessments,
  loadRules,
  type Candidate,
  type CandidateScope,
  type SavedRules,
} from './facts.js';

const scorer = createScorer(credit);

/**
 * The most people one request will score. It protects the API. Past it the
 * request is refused: a partial ranking could leave out the best match.
 */
export const MAX_CANDIDATES = 50_000;

/** A read-only snapshot: every query in it sees the same moment, and it takes no row locks. */
export function inSnapshot<T>(db: Db, work: (tx: Tx, now: string) => Promise<T>): Promise<T> {
  return db.transaction(
    async (tx) => {
      const [clock] = await tx.execute<{ now: string }>(
        sql`SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`,
      );
      if (clock === undefined) throw new Error('The database clock is unavailable');
      return work(tx, clock.now);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export interface Scope extends CandidateScope {
  name: string;
  rules: SavedRules;
}

export async function loadScope(
  tx: Tx,
  input: { projectId: string; includePipeline: boolean; asOf: string },
): Promise<Scope> {
  const { name, rules } = await loadRules(tx, input.projectId);
  // With no rules, everyone would look like a match.
  if (rules.items.length === 0) {
    throw new AppError({
      code: 'PRECONDITION_FAILED',
      reason: 'no_usable_rules',
      message:
        'This project has no usable rules, so we can’t rank anyone yet. Add a skill, a field or a minimum number of hours to its matching rules.',
    });
  }
  const project: ProjectFacts = {
    projectId: input.projectId,
    requirements: rules.items,
    assessmentIds: await loadRelevantAssessments(tx, input.projectId),
  };
  return { name, rules, project, includePipeline: input.includePipeline, asOf: input.asOf };
}

/** Calls `visit` once per person considered, a batch at a time. */
export async function eachCandidate(
  tx: Tx,
  scope: CandidateScope,
  visit: (candidate: Candidate) => void,
): Promise<void> {
  let afterId: string | null = null;
  let total = 0;
  for (;;) {
    const ids: string[] = await loadCandidateIds(tx, scope, afterId);
    total += ids.length;
    if (total > MAX_CANDIDATES) {
      throw new AppError({
        code: 'PRECONDITION_FAILED',
        reason: 'ranking_too_large',
        message: 'There are too many people to rank at once.',
      });
    }
    for (const candidate of await loadCandidates(tx, scope, ids)) visit(candidate);
    if (ids.length < FACTS_BATCH) return;
    afterId = ids.at(-1) ?? null;
  }
}

export interface Ranking {
  counts: Record<MatchGroup, number>;
  /** Everyone in the chosen group, best first. */
  order: string[];
  /** Covers the rules and every fact used or shown, for everyone considered. */
  digest: string;
}

export async function rankGroup(tx: Tx, scope: Scope, group: MatchGroup): Promise<Ranking> {
  const { project } = scope;
  const counts: Record<MatchGroup, number> = { ranked: 0, needs_checking: 0, excluded: 0 };
  const digest = createHash('sha256').update(
    JSON.stringify([
      MATCH_VERSION,
      TAXONOMY_VERSION,
      scope.name,
      scope.includePipeline,
      project,
      scope.rules.revision,
    ]),
  );
  const slots: MatchScore[] = [];
  await eachCandidate(tx, scope, (candidate) => {
    digest.update('\n').update(JSON.stringify(candidate));
    const person = checkEligibility(project, candidate.facts).group;
    counts[person] += 1;
    if (person !== group) return;
    // Keep only what ordering needs, so memory stays small however many people there are.
    const match = scorer.score(project, candidate.facts);
    slots.push({ ...match, parts: [], contributions: [], gaps: [] });
  });
  slots.sort(compareMatches);
  return { counts, order: slots.map(({ expertId }) => expertId), digest: digest.digest('hex') };
}

const PART_LABELS: Record<MatchPartView['key'], string> = {
  skills: 'Skills',
  domains: 'Fields',
  experience: 'Experience',
  past_scores: 'Past scores',
  past_projects: 'Past projects',
};

function checkLabel(
  detail: CheckDetail,
  key: string,
  hours: number | null,
  minimum: number | null,
): string {
  switch (detail) {
    case 'ok':
      if (key === 'hours') {
        return hours === null
          ? 'Free hours aren’t known, and this project has no minimum.'
          : `${hours} hours a week are free.`;
      }
      if (key === 'account') return 'The account is active.';
      if (key === 'pool') return 'Open to new projects.';
      return 'Not already on this project.';
    case 'account_inactive':
      return 'The account isn’t active.';
    case 'pool_inactive':
      return 'Not open to new projects right now.';
    case 'already_assigned':
      return 'Already on this project.';
    case 'no_free_hours':
      return 'No free hours.';
    case 'below_min_hours':
      return `${hours ?? 0} hours a week are free. This project needs at least ${minimum ?? 0}.`;
    case 'hours_unknown':
      return minimum === null
        ? 'Free hours aren’t known, and this project has no minimum.'
        : `Free hours aren’t known. This project needs at least ${minimum} a week. Ask the expert to update their hours, or change the rule.`;
  }
}

function checksOf(
  project: ProjectFacts,
  { checks, freeHours }: ReturnType<typeof checkEligibility>,
): MatchCheckView[] {
  const rule = project.requirements.find(({ kind }) => kind === 'min_weekly_hours');
  const minimum = rule?.kind === 'min_weekly_hours' ? rule.value : null;
  return checks.map(({ key, state, detail }) => ({
    key,
    state,
    label: checkLabel(detail, key, freeHours, minimum),
  }));
}

/** Rows for these people, in this order, from the same snapshot that ranked them. */
export async function loadRows(
  tx: Tx,
  scope: Scope,
  expertIds: readonly string[],
  offset: number,
): Promise<MatchRow[]> {
  const loaded = new Map(
    (await loadCandidates(tx, scope, expertIds)).map((row) => [row.facts.expertId, row]),
  );
  return expertIds.map((expertId, index) => {
    const candidate = loaded.get(expertId);
    if (candidate === undefined) throw new Error('A ranked expert is missing from the snapshot');
    const eligibility = checkEligibility(scope.project, candidate.facts);
    const match = scorer.score(scope.project, candidate.facts);
    return {
      expertId,
      name: candidate.name,
      position: offset + index + 1,
      score: match.score,
      parts: match.parts.map(({ key, applies, points, maxPoints }) => ({
        key,
        label: PART_LABELS[key],
        points: applies ? points : null,
        maxPoints: applies ? shownMaximum(maxPoints, points) : null,
      })),
      reasons: toReasons(match),
      checks: checksOf(scope.project, eligibility),
      freeHours: eligibility.freeHours,
      onboarded: candidate.facts.onboarded,
    };
  });
}
