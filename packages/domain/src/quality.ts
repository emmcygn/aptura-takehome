/*
 * Expert quality scoring: from one assignment's evidence to a re-staff tier.
 * Pure functions, no I/O. The rules, with sources, are in
 * docs/quality-rubric.md. Everything is on a 0–100 scale unless it says 1–5.
 *
 * Fairness rules in one place:
 * - Shrinkage: each dimension is pulled toward the project's mean with the
 *   weight of K = 10 observations, so a small sample can't look extreme.
 * - Confidence band: 80% (z = 1.2816). Promotions use the band's low end;
 *   "do not re-staff" on score needs the band's high end below the bar, so
 *   doubt always helps the expert.
 * - Exposure: throughput is tasks per active day since the expert joined,
 *   against peers over the same window, so a late joiner isn't compared
 *   with people who had more time.
 * - Too little work (under 10 gold items or 5 reviewed tasks) gives
 *   Provisional, never a verdict. A compliance breach is the one exception.
 */

export const QUALITY_RUBRIC_VERSION = 'quality-v1';

export const QUALITY_DIMENSIONS = [
  'gold_accuracy',
  'reviewer_score',
  'ai_depth',
  'reliability',
  'responsiveness',
  'throughput',
] as const;
export type QualityDimension = (typeof QUALITY_DIMENSIONS)[number];

/** Weights add up to 100. */
export const DIMENSION_WEIGHTS: Readonly<Record<QualityDimension, number>> = {
  gold_accuracy: 30,
  reviewer_score: 20,
  ai_depth: 15,
  reliability: 15,
  responsiveness: 10,
  throughput: 10,
};

export const DIMENSION_LABELS: Readonly<Record<QualityDimension, string>> = {
  gold_accuracy: 'Gold accuracy',
  reviewer_score: 'Reviewer score',
  ai_depth: 'Depth (AI assessed)',
  reliability: 'Reliability',
  responsiveness: 'Responsiveness',
  throughput: 'Throughput per active day',
};

/** How many observations the project prior is worth. */
export const SHRINKAGE_K = 10;
/** Two-sided 80% interval. */
export const Z80 = 1.2816;
export const MIN_GOLD_ITEMS = 10;
export const MIN_REVIEWED_TASKS = 5;
/** Item scores on 0–100 never count as more certain than this spread. */
const SD_FLOOR = 12.5;

export const THRESHOLDS = {
  priority: { composite: 85, gold: 90 },
  eligible: { composite: 70, gold: 80 },
  review: { composite: 55 },
  doNot: { composite: 55, gold: 70 },
  /** Mean |AI − human| on the 1–5 scale. */
  judgeHumanGap: 1.5,
  /** Krippendorff's alpha below this is unreliable (Krippendorff 2004). */
  reviewerAlpha: 0.667,
  thinInputShare: 0.5,
  missedDeadlineRate: 0.8,
  slowResponse: 50,
} as const;

/** Judge trusted for a project when Cohen's kappa against humans reaches this. */
export const JUDGE_TRUST_KAPPA = 0.6;
/** The label count the trust rule wants before it is more than a first read. */
export const JUDGE_TRUST_LABELS = 200;

export const QUALITY_TIER_ORDER = [
  'restaff_priority',
  'eligible',
  'needs_review',
  'provisional',
  'do_not_restaff',
] as const;
export type Tier = (typeof QUALITY_TIER_ORDER)[number];

export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  restaff_priority: 'Re-staff priority',
  eligible: 'Eligible',
  needs_review: 'Needs review',
  provisional: 'Provisional',
  do_not_restaff: 'Do not re-staff',
};

export const REASON_CODES = [
  'LOW_GOLD',
  'LOW_N',
  'LATE_JOIN_ADJ',
  'MISSED_DEADLINE',
  'SLOW_RESPONSE',
  'REVIEWER_DISAGREE',
  'JUDGE_HUMAN_CONFLICT',
  'COMPLIANCE',
  'THIN_INPUT',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export const REASON_LABELS: Readonly<Record<ReasonCode, string>> = {
  LOW_GOLD: 'Gold accuracy below 80%',
  LOW_N: 'Too few tasks to judge yet',
  LATE_JOIN_ADJ: 'Joined late: judged per active day, pulled toward the project mean',
  MISSED_DEADLINE: 'Missed deadlines or abandoned tasks',
  SLOW_RESPONSE: 'Slow to pick up tasks',
  REVIEWER_DISAGREE: 'Reviewers disagree with each other',
  JUDGE_HUMAN_CONFLICT: 'AI and human scores disagree',
  COMPLIANCE: 'Compliance breach',
  THIN_INPUT: 'Thin input in most work',
};

/** What happened on one assignment. */
export interface AssignmentEvidence {
  gold: { items: number; correct: number };
  /** Ops's scores, 1–5, one per reviewed task. */
  reviewerScores: readonly number[];
  /** The AI assessor's depth score, 1–5, one per assessed task. */
  aiDepthScores: readonly number[];
  /** Closed tasks: on time, late or abandoned. */
  tasks: { closed: number; onTime: number; abandoned: number };
  /** Hours from a task being handed over to it being handed in. */
  responseHours: readonly number[];
  /** Tasks handed in, and days the expert could work, since they joined. */
  submitted: number;
  activeDays: number;
  joinedLate: boolean;
  complianceBreach: boolean;
  /** Assessed tasks the AI flagged as thin input. */
  thinInput: { flagged: number; assessed: number };
  /** Overall AI score and human score, both 1–5, for tasks that have both. */
  aiHumanPairs: readonly { ai: number; human: number }[];
  /** Krippendorff's alpha between reviewers, when two or more scored the same work. */
  reviewerAlpha: number | null;
}

/** The project's means per dimension (0–100) and peers' tasks per active day. */
export interface ProjectPrior {
  means: Readonly<Record<QualityDimension, number>>;
  peerTasksPerActiveDay: number;
}

export interface DimensionScore {
  /** The raw value, or null with no observations. */
  observed: number | null;
  /** After shrinkage toward the project mean. */
  shrunk: number;
  low: number;
  high: number;
  n: number;
  weight: number;
}

export interface QualityResult {
  rubricVersion: string;
  dimensions: Record<QualityDimension, DimensionScore>;
  composite: number;
  bandLow: number;
  bandHigh: number;
  tier: Tier;
  reasonCodes: ReasonCode[];
  /** For ops: the rule that decided the tier, in words. */
  decidedBy: string;
}

const clamp = (value: number, low = 0, high = 100) => Math.min(high, Math.max(low, value));
const round2 = (value: number) => Math.round(value * 100) / 100;

function check(value: number, name: string, low: number, high: number): void {
  if (!Number.isFinite(value) || value < low || value > high) {
    throw new RangeError(`quality: ${name} must be between ${low} and ${high}`);
  }
}

/** Bayesian average: `(k·prior + n·observed) / (k + n)`. */
export function shrink(observed: number, n: number, prior: number, k = SHRINKAGE_K): number {
  check(n, 'n', 0, Number.MAX_SAFE_INTEGER);
  if (n === 0) return prior;
  return (k * prior + n * observed) / (k + n);
}

/**
 * Wilson score interval for `successes` out of `trials` (Wilson 1927; see
 * evanmiller.org/how-not-to-sort-by-average-rating). Fractions allowed, so
 * prior pseudo-counts can be added. Returns proportions, 0 to 1.
 */
export function wilsonInterval(
  successes: number,
  trials: number,
  z = Z80,
): { low: number; high: number } {
  check(trials, 'trials', 0, Number.MAX_SAFE_INTEGER);
  check(successes, 'successes', 0, trials);
  if (trials === 0) return { low: 0, high: 1 };
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/** A rate (gold, reliability), shrunk with K prior pseudo-trials, with a Wilson band. */
function rateDimension(successes: number, trials: number, priorMean: number, weight: number) {
  check(trials, 'trials', 0, Number.MAX_SAFE_INTEGER);
  check(successes, 'successes', 0, trials);
  const prior = priorMean / 100;
  const pseudoSuccesses = successes + SHRINKAGE_K * prior;
  const pseudoTrials = trials + SHRINKAGE_K;
  const { low, high } = wilsonInterval(pseudoSuccesses, pseudoTrials);
  const dimension: DimensionScore = {
    observed: trials === 0 ? null : (100 * successes) / trials,
    shrunk: (100 * pseudoSuccesses) / pseudoTrials,
    low: 100 * low,
    high: 100 * high,
    n: trials,
    weight,
  };
  return { dimension, se: (100 * (high - low)) / (2 * Z80) };
}

/** A mean of item scores (0–100), shrunk, with mean ± z·SE where SE = sd/√(n + K). */
function scoreDimension(items: readonly number[], priorMean: number, weight: number) {
  const n = items.length;
  const mean = n === 0 ? priorMean : items.reduce((sum, value) => sum + value, 0) / n;
  const variance = n < 2 ? 0 : items.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1);
  const sd = Math.max(Math.sqrt(variance), SD_FLOOR);
  const se = sd / Math.sqrt(n + SHRINKAGE_K);
  const shrunk = shrink(mean, n, priorMean);
  const dimension: DimensionScore = {
    observed: n === 0 ? null : mean,
    shrunk,
    low: clamp(shrunk - Z80 * se),
    high: clamp(shrunk + Z80 * se),
    n,
    weight,
  };
  return { dimension, se };
}

/** 1–5 to 0–100: 1 is 0, 3 is 50, 5 is 100. */
export function fivePointToHundred(score: number): number {
  check(score, '1–5 score', 1, 5);
  return ((score - 1) / 4) * 100;
}

/** 0–100 to 1–5, for showing a composite as "4.6/5". */
export function hundredToFivePoint(score: number): number {
  check(score, '0–100 score', 0, 100);
  return 1 + (score / 100) * 4;
}

/** Full marks within 4 hours, nothing after 48. */
export function responsivenessScore(hours: number): number {
  check(hours, 'response hours', 0, Number.MAX_SAFE_INTEGER);
  return clamp((100 * (48 - hours)) / 44);
}

/** Peer pace scores 80; 25% faster than peers or more scores 100. */
export function throughputScore(tasksPerDay: number, peerTasksPerDay: number): number {
  check(tasksPerDay, 'tasks per day', 0, Number.MAX_SAFE_INTEGER);
  if (peerTasksPerDay <= 0) return 80;
  return clamp(80 * (tasksPerDay / peerTasksPerDay));
}

/** Whole days from joining to the end of the window, at least 1. */
export function activeDaysBetween(joinedAt: Date, endAt: Date): number {
  const days = Math.ceil((endAt.getTime() - joinedAt.getTime()) / 86_400_000);
  return Math.max(1, days);
}

function throughputDimension(
  submitted: number,
  activeDays: number,
  prior: ProjectPrior,
  weight: number,
) {
  check(activeDays, 'active days', 0, 3650);
  check(submitted, 'submitted', 0, Number.MAX_SAFE_INTEGER);
  const priorMean = prior.means.throughput;
  if (activeDays === 0) {
    return scoreDimension([], priorMean, weight);
  }
  const rate = submitted / activeDays;
  const observed = throughputScore(rate, prior.peerTasksPerActiveDay);
  // Poisson: the rate's SE is √count / days, then scaled like the score.
  const peer = prior.peerTasksPerActiveDay > 0 ? prior.peerTasksPerActiveDay : 1;
  const rawSe = Math.max(Math.sqrt(Math.max(submitted, 1)) / activeDays, 0.05) * (80 / peer);
  const n = activeDays;
  const shrunk = shrink(observed, n, priorMean);
  const se = (rawSe * n) / (n + SHRINKAGE_K) + SD_FLOOR / Math.sqrt(n + SHRINKAGE_K) / 2;
  const dimension: DimensionScore = {
    observed,
    shrunk,
    low: clamp(shrunk - Z80 * se),
    high: clamp(shrunk + Z80 * se),
    n,
    weight,
  };
  return { dimension, se };
}

/** Mean absolute difference between AI and human scores, on the 1–5 scale. */
export function judgeHumanGap(pairs: readonly { ai: number; human: number }[]): number | null {
  if (pairs.length === 0) return null;
  for (const { ai, human } of pairs) {
    check(ai, 'AI score', 1, 5);
    check(human, 'human score', 1, 5);
  }
  return pairs.reduce((sum, { ai, human }) => sum + Math.abs(ai - human), 0) / pairs.length;
}

function validate(evidence: AssignmentEvidence, prior: ProjectPrior): void {
  for (const dimension of QUALITY_DIMENSIONS) {
    check(prior.means[dimension], `prior ${dimension}`, 0, 100);
  }
  check(prior.peerTasksPerActiveDay, 'peer tasks per day', 0, 1000);
  const { tasks, thinInput } = evidence;
  check(tasks.onTime, 'on-time tasks', 0, tasks.closed);
  check(tasks.abandoned, 'abandoned tasks', 0, tasks.closed - tasks.onTime);
  check(thinInput.flagged, 'thin-input flags', 0, thinInput.assessed);
  for (const score of [...evidence.reviewerScores, ...evidence.aiDepthScores]) {
    check(score, '1–5 score', 1, 5);
  }
  if (evidence.reviewerAlpha !== null) check(evidence.reviewerAlpha, 'alpha', -1, 1);
}

/** What the tier rules look at, after scoring. Exported so each boundary can be tested. */
export interface TierInputs {
  complianceBreach: boolean;
  /** Under 10 gold items or 5 reviewed tasks. */
  lowN: boolean;
  /** Shrunk gold accuracy, 0–100. */
  gold: number;
  bandLow: number;
  bandHigh: number;
  /** AI-vs-human gap or reviewer disagreement. */
  scoresDisagree: boolean;
}

/**
 * The tier rules, in order: compliance, too little evidence, low gold, doubts
 * about the scores themselves, then the composite band.
 */
export function pickTier(input: TierInputs): { tier: Tier; decidedBy: string } {
  if (input.complianceBreach) {
    return {
      tier: 'do_not_restaff',
      decidedBy: 'A compliance breach always means do not re-staff.',
    };
  }
  if (input.lowN) {
    return {
      tier: 'provisional',
      decidedBy: `Needs at least ${MIN_GOLD_ITEMS} gold items and ${MIN_REVIEWED_TASKS} reviewed tasks before a verdict.`,
    };
  }
  if (input.gold < THRESHOLDS.doNot.gold) {
    return { tier: 'do_not_restaff', decidedBy: 'Gold accuracy is below 70% after shrinkage.' };
  }
  if (input.scoresDisagree) {
    return {
      tier: 'needs_review',
      decidedBy: 'The scores disagree with each other, so a person decides.',
    };
  }
  if (input.bandHigh < THRESHOLDS.doNot.composite) {
    return {
      tier: 'do_not_restaff',
      decidedBy: 'Even the top of the confidence band is below 55.',
    };
  }
  if (input.bandLow >= THRESHOLDS.priority.composite && input.gold >= THRESHOLDS.priority.gold) {
    return {
      tier: 'restaff_priority',
      decidedBy: 'The bottom of the band is 85 or more and gold accuracy is 90% or more.',
    };
  }
  if (input.bandLow >= THRESHOLDS.eligible.composite && input.gold >= THRESHOLDS.eligible.gold) {
    return {
      tier: 'eligible',
      decidedBy: 'The bottom of the band is 70 or more and gold accuracy is 80% or more.',
    };
  }
  return {
    tier: 'needs_review',
    decidedBy: 'The band is too low or too wide for a clear verdict.',
  };
}

/**
 * Scores one assignment and picks its tier with `pickTier`.
 */
export function scoreAssignment(evidence: AssignmentEvidence, prior: ProjectPrior): QualityResult {
  validate(evidence, prior);
  const w = DIMENSION_WEIGHTS;
  const parts = {
    gold_accuracy: rateDimension(
      evidence.gold.correct,
      evidence.gold.items,
      prior.means.gold_accuracy,
      w.gold_accuracy,
    ),
    reviewer_score: scoreDimension(
      evidence.reviewerScores.map(fivePointToHundred),
      prior.means.reviewer_score,
      w.reviewer_score,
    ),
    ai_depth: scoreDimension(
      evidence.aiDepthScores.map(fivePointToHundred),
      prior.means.ai_depth,
      w.ai_depth,
    ),
    reliability: rateDimension(
      evidence.tasks.onTime,
      evidence.tasks.closed,
      prior.means.reliability,
      w.reliability,
    ),
    responsiveness: scoreDimension(
      evidence.responseHours.map(responsivenessScore),
      prior.means.responsiveness,
      w.responsiveness,
    ),
    throughput: throughputDimension(evidence.submitted, evidence.activeDays, prior, w.throughput),
  } satisfies Record<QualityDimension, { dimension: DimensionScore; se: number }>;

  let composite = 0;
  let variance = 0;
  for (const dimension of QUALITY_DIMENSIONS) {
    const share = w[dimension] / 100;
    composite += share * parts[dimension].dimension.shrunk;
    variance += (share * parts[dimension].se) ** 2;
  }
  const spread = Z80 * Math.sqrt(variance);
  const bandLow = clamp(composite - spread);
  const bandHigh = clamp(composite + spread);

  const dimensions = Object.fromEntries(
    QUALITY_DIMENSIONS.map((key) => {
      const d = parts[key].dimension;
      return [
        key,
        {
          ...d,
          observed: d.observed === null ? null : round2(d.observed),
          shrunk: round2(d.shrunk),
          low: round2(d.low),
          high: round2(d.high),
        },
      ];
    }),
  ) as Record<QualityDimension, DimensionScore>;

  const gold = parts.gold_accuracy.dimension.shrunk;
  const gap = judgeHumanGap(evidence.aiHumanPairs);
  const reasons = new Set<ReasonCode>();
  if (evidence.joinedLate) reasons.add('LATE_JOIN_ADJ');
  if (evidence.gold.items > 0 && gold < THRESHOLDS.eligible.gold) reasons.add('LOW_GOLD');
  if (
    evidence.tasks.abandoned > 0 ||
    (evidence.tasks.closed > 0 &&
      evidence.tasks.onTime / evidence.tasks.closed < THRESHOLDS.missedDeadlineRate)
  ) {
    reasons.add('MISSED_DEADLINE');
  }
  if (
    parts.responsiveness.dimension.observed !== null &&
    parts.responsiveness.dimension.observed < THRESHOLDS.slowResponse
  ) {
    reasons.add('SLOW_RESPONSE');
  }
  if (evidence.reviewerAlpha !== null && evidence.reviewerAlpha < THRESHOLDS.reviewerAlpha) {
    reasons.add('REVIEWER_DISAGREE');
  }
  if (gap !== null && gap > THRESHOLDS.judgeHumanGap) reasons.add('JUDGE_HUMAN_CONFLICT');
  if (
    evidence.thinInput.assessed > 0 &&
    evidence.thinInput.flagged / evidence.thinInput.assessed >= THRESHOLDS.thinInputShare
  ) {
    reasons.add('THIN_INPUT');
  }

  if (evidence.complianceBreach) reasons.add('COMPLIANCE');
  const lowN =
    evidence.gold.items < MIN_GOLD_ITEMS || evidence.reviewerScores.length < MIN_REVIEWED_TASKS;
  if (lowN) reasons.add('LOW_N');
  const { tier, decidedBy } = pickTier({
    complianceBreach: evidence.complianceBreach,
    lowN,
    gold,
    bandLow,
    bandHigh,
    scoresDisagree: reasons.has('JUDGE_HUMAN_CONFLICT') || reasons.has('REVIEWER_DISAGREE'),
  });

  return {
    rubricVersion: QUALITY_RUBRIC_VERSION,
    dimensions,
    composite: round2(composite),
    bandLow: round2(Math.min(bandLow, composite)),
    bandHigh: round2(Math.max(bandHigh, composite)),
    tier,
    reasonCodes: REASON_CODES.filter((code) => reasons.has(code)),
    decidedBy,
  };
}

/** The tier in force: a person's override wins, except over a compliance breach. */
export function effectiveTier(
  computed: Tier,
  override: Tier | null,
  complianceBreach: boolean,
): Tier {
  if (complianceBreach) return 'do_not_restaff';
  return override ?? computed;
}

/**
 * Cohen's kappa for two raters' pass/fail labels on the same items
 * (Cohen 1960). 1 is perfect agreement, 0 is chance.
 */
export function cohensKappa(pairs: readonly { a: boolean; b: boolean }[]): {
  kappa: number;
  n: number;
  observed: number;
  expected: number;
} {
  const n = pairs.length;
  if (n === 0) return { kappa: 0, n, observed: 0, expected: 0 };
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (const { a, b } of pairs) {
    if (a === b) agree += 1;
    if (a) aYes += 1;
    if (b) bYes += 1;
  }
  const observed = agree / n;
  const expected = (aYes / n) * (bYes / n) + (1 - aYes / n) * (1 - bYes / n);
  const kappa = expected === 1 ? (observed === 1 ? 1 : 0) : (observed - expected) / (1 - expected);
  return { kappa: Math.round(kappa * 100) / 100, n, observed, expected };
}

/**
 * Whether the AI judge can be trusted on this project. It is trusted only at κ ≥ 0.6 on at least
 * `JUDGE_TRUST_LABELS` labels. Below that many it is provisional, whatever κ says (compliance C9),
 * so the label can never say more than the rule.
 */
export function judgeTrust(
  kappa: number,
  labels: number,
): {
  trusted: boolean;
  enoughLabels: boolean;
  /** Too few labels to judge yet. */
  provisional: boolean;
  /** The short label: "Trusted (κ ≥ 0.6)", "Not trusted (κ < 0.6)" or "Provisional (17 of 200 labels)". */
  badge: string;
  summary: string;
} {
  const agrees = kappa >= JUDGE_TRUST_KAPPA;
  const enoughLabels = labels >= JUDGE_TRUST_LABELS;
  const trusted = agrees && enoughLabels;
  const provisional = !enoughLabels;
  const badge = provisional
    ? `Provisional (${labels} of ${JUDGE_TRUST_LABELS} labels)`
    : trusted
      ? `Trusted (κ ≥ ${JUDGE_TRUST_KAPPA})`
      : `Not trusted (κ < ${JUDGE_TRUST_KAPPA})`;
  const summary = provisional
    ? `Judge provisional for this project: κ ${kappa.toFixed(2)} on ${labels} labels, under the ${JUDGE_TRUST_LABELS} the rule wants. It is not trusted until then. Humans decide.`
    : trusted
      ? `Judge trusted for this project: yes (κ ${kappa.toFixed(2)} ≥ ${JUDGE_TRUST_KAPPA}, ${labels} labels)`
      : `Judge trusted for this project: no (κ ${kappa.toFixed(2)} < ${JUDGE_TRUST_KAPPA}). Humans decide.`;
  return { trusted, enoughLabels, provisional, badge, summary };
}

/**
 * The ranking reason ops sees, e.g. "Strong on Oncology review (4.6/5, 12 tasks)".
 * `score` is the composite, 0–100.
 */
export function pastPerformanceReason(input: {
  tier: Tier;
  projectName: string;
  score: number;
  tasks: number;
}): string {
  const lead = {
    restaff_priority: 'Strong on',
    eligible: 'Solid on',
    needs_review: 'Mixed results on',
    provisional: 'Too early to judge on',
    do_not_restaff: 'Not re-staffed after',
  } satisfies Record<Tier, string>;
  const out = hundredToFivePoint(input.score).toFixed(1);
  const tasks = `${input.tasks} ${input.tasks === 1 ? 'task' : 'tasks'}`;
  return `${lead[input.tier]} ${input.projectName} (${out}/5, ${tasks})`;
}

/** Ranking points for past performance: a small boost, no effect, or excluded. */
export function pastPerformanceBoost(tier: Tier): number | 'exclude' {
  if (tier === 'do_not_restaff') return 'exclude';
  return tier === 'restaff_priority' ? 3 : 0;
}
