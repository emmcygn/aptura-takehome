import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Requirement } from '../requirements.js';
import { countsTowardsScore, type FactSource, type SourcedTag } from '../types.js';
import type {
  ExpertFacts,
  MatchResultFact,
  ProjectFacts,
  ProjectStint,
  StintOutcome,
} from './facts.js';
import { checkNumber } from './numeric.js';
import { pastPerformanceBoost, pastPerformanceReason } from '@aptura/domain';

export type Credit = (required: string, held: string, kind: 'skill' | 'domain') => 0 | 0.5 | 1;

export const MATCH_VERSION = 'match-v1';
export const PART_KEYS = [
  'skills',
  'domains',
  'experience',
  'past_scores',
  'past_projects',
] as const;

const WEIGHTS = {
  skills: 40,
  domains: 20,
  experience: 10,
  past_scores: 20,
  past_projects: 10,
} satisfies Record<ScorePart['key'], number>;

export interface ScorePart {
  key: (typeof PART_KEYS)[number];
  applies: boolean;
  value: number;
  points: number;
  maxPoints: number;
}

type TagKind = 'skill' | 'domain';
type TagCredit = 'exact' | 'narrower' | 'related';
type TagMatchDetail = { required: string; held: string; importance: 'required' | 'preferred' };
type TagDetails = Record<`${TagKind}_${TagCredit}`, TagMatchDetail> &
  Record<`gap_${TagKind}`, { required: string; held: string | null }>;

interface Details extends TagDetails {
  experience: { years: number; target: number };
  gap_experience: { years: number | null; target: number };
  neutral_scores: { noAssessments: boolean };
  past_score: {
    score: number;
    status: MatchResultFact['status'];
    resultKind: MatchResultFact['kind'];
  };
  gap_score_missing: { resultKind: MatchResultFact['kind'] };
  gap_result_missing: Record<never, never>;
  neutral_projects: { hasProjects: boolean };
  past_project: { outcome: StintOutcome; sharedTag: string | null };
}

export type ContributionKind = keyof Details;
export type Contribution = {
  [Kind in ContributionKind]: {
    part: ScorePart['key'];
    key: string;
    kind: Kind;
    detail: Details[Kind] & { value: number; rawPoints: number };
    points: number;
    source: FactSource | null;
  };
}[ContributionKind];

export interface MatchScore {
  expertId: string;
  score: number;
  /** Ops-only ranking reason from the quality tier. It moves the order, never the score shown. */
  pastPerformance?: { reason: string; boost: number } | null;
  parts: ScorePart[];
  contributions: Contribution[];
  gaps: Contribution[];
  order: { total: number; skills: number; pastScores: number; tie: string };
}

interface PartCalculation {
  maxPoints: number;
  value: number;
  contributions: Contribution[];
  gaps: Contribution[];
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isoTime = z.iso.datetime({ offset: true });
function timestamp(value: string) {
  if (!isoTime.safeParse(value).success) throw new RangeError('Invalid match timestamp');
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new RangeError('Invalid match timestamp');
  // JS dates truncate fractional seconds after three digits. Preserve the rest for ties.
  const submillisecond = /\.(\d{3})(\d*[1-9])0*(?:Z|[+-])/.exec(value)?.[2] ?? '';
  return { milliseconds, submillisecond };
}

function newestBy<Keyed>(
  entries: readonly Keyed[],
  keyOf: (entry: Keyed) => string,
  timeOf: (entry: Keyed) => string,
  compareTie: (a: Keyed, b: Keyed) => number,
): Keyed[] {
  const latest = new Map<string, { entry: Keyed; time: ReturnType<typeof timestamp> }>();
  for (const entry of entries) {
    const time = timestamp(timeOf(entry));
    const key = keyOf(entry);
    const current = latest.get(key);
    if (
      !current ||
      (time.milliseconds - current.time.milliseconds ||
        compareText(time.submillisecond, current.time.submillisecond) ||
        compareTie(entry, current.entry)) > 0
    ) {
      latest.set(key, { entry, time });
    }
  }
  return [...latest.entries()].sort(([a], [b]) => compareText(a, b)).map(([, { entry }]) => entry);
}

export function newestResults(results: readonly MatchResultFact[]): MatchResultFact[] {
  for (const { score } of results) {
    if (score !== null) checkNumber(score, 0, 100);
  }
  return newestBy(
    results,
    ({ assessmentId }) => assessmentId,
    ({ decidedAt }) => decidedAt,
    (a, b) =>
      Number(a.kind === 'project_test') - Number(b.kind === 'project_test') ||
      compareText(a.resultId, b.resultId),
  );
}

function contribution<Kind extends ContributionKind>(
  kind: Kind,
  part: ScorePart['key'],
  key: string,
  detail: Details[Kind],
  value = 0,
  source: FactSource | null = null,
): Extract<Contribution, { kind: Kind }> {
  // Kind and detail travel together through the constructor and public union.
  return {
    kind,
    part,
    key,
    detail: { ...detail, value, rawPoints: 0 },
    points: 0,
    source,
  } as Extract<Contribution, { kind: Kind }>;
}

type TagRule = Extract<Requirement, { kind: TagKind }>;
type TagCandidate = SourcedTag & { credit: 0.5 | 1; match: TagCredit };

const MATCH_PRIORITY = { exact: 3, narrower: 2, related: 1 } satisfies Record<TagCredit, number>;

function sourceOrder(source: FactSource): string {
  return JSON.stringify([
    source.origin,
    source.parseId,
    source.checkedAt,
    source.strength,
    source.confidence,
    source.evidence.map(({ start, end, context, quote }) => [start, end, context, quote]),
  ]);
}

function compareCandidates(a: TagCandidate, b: TagCandidate): number {
  return (
    MATCH_PRIORITY[b.match] - MATCH_PRIORITY[a.match] ||
    Number(b.source.checkedAt !== null) - Number(a.source.checkedAt !== null) ||
    compareText(a.value, b.value) ||
    compareText(sourceOrder(a.source), sourceOrder(b.source))
  );
}

function tagPart(
  part: 'skills' | 'domains',
  rules: readonly TagRule[],
  facts: readonly SourcedTag[],
  credit: Credit,
): PartCalculation {
  const weight = (rule: TagRule) => (rule.importance === 'required' ? 1 : 0.5);
  const denominator = rules.reduce((sum, rule) => sum + weight(rule), 0);
  const contributions: Contribution[] = [];
  const gaps: Contribution[] = [];
  let earned = 0;
  for (const rule of rules) {
    const candidates = facts
      .flatMap((fact): TagCandidate[] => {
        const amount = credit(rule.tag, fact.value, rule.kind);
        if (!amount) return [];
        // Full credit both ways identifies aliases of the same taxonomy term.
        const match =
          amount === 0.5
            ? 'related'
            : rule.tag === fact.value || credit(fact.value, rule.tag, rule.kind) === 1
              ? 'exact'
              : 'narrower';
        return [{ ...fact, credit: amount, match }];
      })
      .sort(compareCandidates);
    const best = candidates.find(countsTowardsScore);
    const uncounted = candidates.find((fact) => !countsTowardsScore(fact));
    if (best) {
      const weightedCredit = weight(rule) * best.credit;
      earned += weightedCredit;
      contributions.push(
        contribution(
          `${rule.kind}_${best.match}`,
          part,
          `${part}:${rule.id}`,
          { required: rule.tag, held: best.value, importance: rule.importance },
          weightedCredit / denominator,
          best.source,
        ),
      );
    }
    // Once a rule is met, a listed-only fact is a gap only if it could earn more.
    if (!best || (uncounted && uncounted.credit > best.credit)) {
      gaps.push(
        contribution(
          `gap_${rule.kind}`,
          part,
          `${part}:gap:${rule.id}`,
          { required: rule.tag, held: uncounted?.value ?? null },
          0,
          uncounted?.source ?? null,
        ),
      );
    }
  }
  return {
    maxPoints: rules.length ? WEIGHTS[part] : 0,
    value: denominator === 0 ? 0 : earned / denominator,
    contributions,
    gaps,
  };
}

function experiencePart(target: number | undefined, years: ExpertFacts['years']): PartCalculation {
  if (years !== null) checkNumber(years.value, 0, 80, true);
  const part = 'experience';
  if (target === undefined) return { maxPoints: 0, value: 0, contributions: [], gaps: [] };
  checkNumber(target, 1, 20, true);
  if (years && countsTowardsScore(years)) {
    const value = Math.min(years.value / target, 1);
    return {
      maxPoints: WEIGHTS[part],
      value,
      contributions: [
        contribution(part, part, part, { years: years.value, target }, value, years.source),
      ],
      gaps: [],
    };
  }
  return {
    maxPoints: WEIGHTS[part],
    value: 0,
    contributions: [],
    gaps: [
      contribution(
        'gap_experience',
        part,
        part,
        { years: years?.value ?? null, target },
        0,
        years?.source ?? null,
      ),
    ],
  };
}

function pastScoresPart(ids: string[], results: MatchResultFact[]): PartCalculation {
  const part = 'past_scores';
  const latest = new Map(newestResults(results).map((result) => [result.assessmentId, result]));
  const relevant = [...new Set(ids)].sort();
  const known = relevant.flatMap((id) => {
    const score = latest.get(id)?.score;
    return score == null ? [] : [score];
  });
  const denominator = known.length + 1;
  const contributions: Contribution[] = [
    contribution(
      'neutral_scores',
      part,
      part,
      { noAssessments: relevant.length === 0 },
      0.5 / denominator,
    ),
  ];
  const gaps: Contribution[] = [];
  for (const id of relevant) {
    const result = latest.get(id);
    const key = `${part}:${id}`;
    if (!result) {
      gaps.push(contribution('gap_result_missing', part, key, {}));
    } else if (result.score === null) {
      gaps.push(contribution('gap_score_missing', part, key, { resultKind: result.kind }));
    } else {
      contributions.push(
        contribution(
          'past_score',
          part,
          key,
          {
            score: result.score,
            status: result.status,
            resultKind: result.kind,
          },
          result.score / 100 / denominator,
        ),
      );
    }
  }
  return {
    maxPoints: WEIGHTS[part],
    value: (known.reduce((sum, score) => sum + score, 0) / 100 + 0.5) / denominator,
    contributions,
    gaps,
  };
}

const OUTCOME_VALUE = {
  completed: 1,
  project_ended: 1,
  active: 0.75,
  performance: 0,
} satisfies Record<StintOutcome, number>;

function pastProjectsPart(
  project: ProjectFacts,
  rules: readonly TagRule[],
  stints: readonly ProjectStint[],
  credit: Credit,
): PartCalculation {
  const part = 'past_projects';
  const eligible = stints.filter(
    (stint) =>
      Object.hasOwn(OUTCOME_VALUE, stint.outcome) &&
      (stint.outcome !== 'active' || stint.projectId !== project.projectId),
  );
  const sharedTags = new Map<ProjectStint, string | null>();
  for (const stint of eligible) {
    if (stint.projectId === project.projectId) {
      sharedTags.set(stint, null);
    } else {
      const match = rules.find(({ kind, tag }) =>
        (kind === 'skill' ? stint.skills : stint.domains).some(
          (held) => credit(tag, held, kind) === 1 || credit(held, tag, kind) === 1,
        ),
      );
      if (match) sharedTags.set(stint, match.tag);
    }
  }
  const latest = newestBy(
    [...sharedTags.keys()],
    ({ projectId }) => projectId,
    ({ at }) => at,
    (a, b) => compareText(a.assignmentId, b.assignmentId),
  );
  const denominator = latest.length + 1;
  const contributions = [
    contribution(
      'neutral_projects',
      part,
      part,
      { hasProjects: latest.length > 0 },
      0.5 / denominator,
    ),
    ...latest.map((stint) =>
      contribution(
        'past_project',
        part,
        `${part}:${stint.projectId}`,
        { outcome: stint.outcome, sharedTag: sharedTags.get(stint) ?? null },
        OUTCOME_VALUE[stint.outcome] / denominator,
      ),
    ),
  ];
  return {
    maxPoints: WEIGHTS[part],
    value: latest.reduce((sum, stint) => sum + OUTCOME_VALUE[stint.outcome], 0.5) / denominator,
    contributions,
    gaps: [],
  };
}

/** Entries arrive in the required tie order. All allocations use whole tenths. */
function apportion(rawPoints: number[], target: number): number[] {
  const allocations = rawPoints.map((points, index) => {
    // Remove floating-point noise before comparing mathematical ties.
    const quota = Number((points * 10).toFixed(12));
    const tenths = Math.floor(quota);
    return { index, tenths, remainder: Number((quota - tenths).toFixed(12)) };
  });
  const remaining = target - allocations.reduce((sum, entry) => sum + entry.tenths, 0);
  const ranked = allocations.slice().sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const entry of ranked.slice(0, remaining)) {
    entry.tenths++;
  }
  return allocations.map(({ tenths }) => tenths);
}

export function createScorer(credit: Credit): {
  score(project: ProjectFacts, expert: ExpertFacts): MatchScore;
} {
  const checkedCredit: Credit = (required, held, kind) => {
    const amount = credit(required, held, kind);
    if (amount !== 0 && amount !== 0.5 && amount !== 1)
      throw new RangeError('Invalid match credit');
    return amount;
  };
  return {
    score(project, expert) {
      const rules = project.requirements
        .filter((rule): rule is TagRule => rule.kind === 'skill' || rule.kind === 'domain')
        .sort((a, b) => compareText(a.id, b.id));
      const target = project.requirements.find((rule) => rule.kind === 'min_years')?.value;
      const calculations = [
        tagPart(
          'skills',
          rules.filter((rule) => rule.kind === 'skill'),
          expert.skills,
          checkedCredit,
        ),
        tagPart(
          'domains',
          rules.filter((rule) => rule.kind === 'domain'),
          expert.domains,
          checkedCredit,
        ),
        experiencePart(target, expert.years),
        pastScoresPart(project.assessmentIds, expert.results),
        pastProjectsPart(project, rules, expert.stints, checkedCredit),
      ] as const;
      const scale = 100 / calculations.reduce((sum, part) => sum + part.maxPoints, 0);
      const raw = calculations.map((part) => part.maxPoints * part.value * scale);
      const nanos = Math.round(raw.reduce((sum, points) => sum + points, 0) * 1e9);
      const totalTenths = Math.floor((nanos + 5e7) / 1e8);
      const points = apportion(raw, totalTenths);
      const contributions: Contribution[] = [];
      const gaps: Contribution[] = [];
      const parts = PART_KEYS.map((key, index): ScorePart => {
        const calculation = calculations[index];
        const partTenths = points[index] ?? 0;
        if (!calculation) throw new RangeError('Invalid match part');
        const maxPoints = calculation.maxPoints * scale;
        const entries = calculation.contributions.sort((a, b) => compareText(a.key, b.key));
        const rawEntries = entries.map(({ detail }) => detail.value * maxPoints);
        const apportioned = apportion(rawEntries, partTenths);
        entries.forEach((entry, i) => {
          entry.points = (apportioned[i] ?? 0) / 10;
          entry.detail.rawPoints = rawEntries[i] ?? 0;
        });
        contributions.push(...entries);
        gaps.push(...calculation.gaps);
        return {
          key,
          applies: maxPoints > 0,
          value: calculation.value,
          points: partTenths / 10,
          maxPoints,
        };
      });
      const quality = expert.quality ?? null;
      const boost = quality === null ? 0 : pastPerformanceBoost(quality.tier);
      return {
        expertId: expert.expertId,
        score: totalTenths / 10,
        ...(quality === null
          ? {}
          : {
              pastPerformance: {
                reason: pastPerformanceReason({
                  tier: quality.tier,
                  projectName: quality.projectName,
                  score: quality.composite,
                  tasks: quality.tasks,
                }),
                boost: boost === 'exclude' ? 0 : boost,
              },
            }),
        parts,
        contributions,
        gaps,
        order: {
          total: nanos / 1e9 + (boost === 'exclude' ? 0 : boost),
          skills: calculations[0].value,
          pastScores: calculations[3].value,
          tie: createHash('sha256').update(`${project.projectId}:${expert.expertId}`).digest('hex'),
        },
      };
    },
  };
}

export function compareMatches(a: MatchScore, b: MatchScore): number {
  return (
    b.order.total - a.order.total ||
    b.order.skills - a.order.skills ||
    b.order.pastScores - a.order.pastScores ||
    compareText(a.order.tie, b.order.tie)
  );
}
