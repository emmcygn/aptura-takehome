import { describe, expect, it } from 'vitest';
import {
  activeDaysBetween,
  cohensKappa,
  DIMENSION_WEIGHTS,
  effectiveTier,
  fivePointToHundred,
  hundredToFivePoint,
  judgeHumanGap,
  judgeTrust,
  pastPerformanceBoost,
  pastPerformanceReason,
  pickTier,
  responsivenessScore,
  scoreAssignment,
  shrink,
  throughputScore,
  wilsonInterval,
  type AssignmentEvidence,
  type ProjectPrior,
  type TierInputs,
} from './quality.js';

const prior: ProjectPrior = {
  means: {
    gold_accuracy: 85,
    reviewer_score: 70,
    ai_depth: 65,
    reliability: 85,
    responsiveness: 75,
    throughput: 80,
  },
  peerTasksPerActiveDay: 1,
};

const repeat = <T>(value: T, times: number): T[] => Array.from({ length: times }, () => value);

/** A strong expert with plenty of work: 24 tasks, all good. */
function strong(fields: Partial<AssignmentEvidence> = {}): AssignmentEvidence {
  return {
    gold: { items: 16, correct: 16 },
    reviewerScores: [...repeat(5, 18), ...repeat(4, 2)],
    aiDepthScores: [...repeat(5, 16), ...repeat(4, 4)],
    tasks: { closed: 24, onTime: 24, abandoned: 0 },
    responseHours: repeat(2, 24),
    submitted: 24,
    activeDays: 20,
    joinedLate: false,
    complianceBreach: false,
    thinInput: { flagged: 0, assessed: 20 },
    aiHumanPairs: repeat({ ai: 4.6, human: 4.8 }, 20),
    reviewerAlpha: null,
    ...fields,
  };
}

/** Weak work at volume: mostly 2s, 60% gold, late. */
function weak(fields: Partial<AssignmentEvidence> = {}): AssignmentEvidence {
  return {
    gold: { items: 20, correct: 12 },
    reviewerScores: repeat(2, 20),
    aiDepthScores: repeat(2, 20),
    tasks: { closed: 20, onTime: 12, abandoned: 2 },
    responseHours: repeat(40, 20),
    submitted: 18,
    activeDays: 30,
    joinedLate: false,
    complianceBreach: false,
    thinInput: { flagged: 4, assessed: 20 },
    aiHumanPairs: repeat({ ai: 2, human: 2 }, 20),
    reviewerAlpha: null,
    ...fields,
  };
}

const tierInputs = (fields: Partial<TierInputs> = {}): TierInputs => ({
  complianceBreach: false,
  lowN: false,
  gold: 95,
  bandLow: 90,
  bandHigh: 95,
  scoresDisagree: false,
  ...fields,
});

describe('weights', () => {
  it('add up to 100', () => {
    expect(Object.values(DIMENSION_WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe('shrink', () => {
  it('is the prior with no data, and moves toward the data as n grows', () => {
    expect(shrink(100, 0, 70)).toBe(70);
    expect(shrink(100, 10, 70)).toBe(85);
    expect(shrink(100, 90, 70)).toBe(97);
  });

  it('refuses a negative n', () => {
    expect(() => shrink(50, -1, 70)).toThrow(RangeError);
  });
});

describe('wilsonInterval', () => {
  it('is the whole range with no trials', () => {
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it('holds the rate, and narrows as trials grow', () => {
    const small = wilsonInterval(9, 10);
    const large = wilsonInterval(90, 100);
    expect(small.low).toBeLessThan(0.9);
    expect(small.high).toBeGreaterThan(0.9);
    expect(large.low).toBeGreaterThan(small.low);
    expect(large.high - large.low).toBeLessThan(small.high - small.low);
  });

  it('matches a known value: 80% lower bound of 9/10 is about 0.72', () => {
    expect(wilsonInterval(9, 10).low).toBeCloseTo(0.7175, 3);
  });

  it('never leaves 0 to 1, even at 0 or all successes', () => {
    expect(wilsonInterval(0, 5).low).toBeCloseTo(0, 10);
    expect(wilsonInterval(5, 5).high).toBeCloseTo(1, 10);
    expect(wilsonInterval(5, 5).high).toBeLessThanOrEqual(1);
  });
});

describe('scale helpers', () => {
  it('map 1–5 to 0–100 and back', () => {
    expect(fivePointToHundred(1)).toBe(0);
    expect(fivePointToHundred(3)).toBe(50);
    expect(fivePointToHundred(5)).toBe(100);
    expect(hundredToFivePoint(90)).toBeCloseTo(4.6);
    expect(() => fivePointToHundred(6)).toThrow(RangeError);
  });

  it('score responsiveness from 4 to 48 hours', () => {
    expect(responsivenessScore(1)).toBe(100);
    expect(responsivenessScore(26)).toBe(50);
    expect(responsivenessScore(72)).toBe(0);
  });

  it('score throughput against peers', () => {
    expect(throughputScore(1, 1)).toBe(80);
    expect(throughputScore(2, 1)).toBe(100);
    expect(throughputScore(0.5, 1)).toBe(40);
  });

  it('count at least one active day', () => {
    const joined = new Date('2026-11-01T00:00:00Z');
    expect(activeDaysBetween(joined, new Date('2026-11-01T05:00:00Z'))).toBe(1);
    expect(activeDaysBetween(joined, new Date('2026-11-11T00:00:00Z'))).toBe(10);
  });
});

describe('pickTier boundaries', () => {
  it('needs band low ≥ 85 and gold ≥ 90 for priority', () => {
    expect(pickTier(tierInputs({ bandLow: 85, gold: 90 })).tier).toBe('restaff_priority');
    expect(pickTier(tierInputs({ bandLow: 84.99, gold: 95 })).tier).toBe('eligible');
    expect(pickTier(tierInputs({ bandLow: 90, gold: 89.99 })).tier).toBe('eligible');
  });

  it('needs band low ≥ 70 and gold ≥ 80 for eligible', () => {
    expect(pickTier(tierInputs({ bandLow: 70, gold: 80 })).tier).toBe('eligible');
    expect(pickTier(tierInputs({ bandLow: 69.99, gold: 85 })).tier).toBe('needs_review');
    expect(pickTier(tierInputs({ bandLow: 75, gold: 79.99 })).tier).toBe('needs_review');
  });

  it('says do not re-staff only when the top of the band is under 55', () => {
    expect(pickTier(tierInputs({ bandLow: 40, bandHigh: 54.99, gold: 80 })).tier).toBe(
      'do_not_restaff',
    );
    expect(pickTier(tierInputs({ bandLow: 40, bandHigh: 55, gold: 80 })).tier).toBe('needs_review');
  });

  it('says do not re-staff when shrunk gold is under 70', () => {
    expect(pickTier(tierInputs({ gold: 69.99 })).tier).toBe('do_not_restaff');
    expect(pickTier(tierInputs({ gold: 70, bandLow: 60 })).tier).toBe('needs_review');
  });

  it('sends disagreeing scores to a person, whatever the band says', () => {
    expect(pickTier(tierInputs({ scoresDisagree: true })).tier).toBe('needs_review');
    expect(pickTier(tierInputs({ scoresDisagree: true, bandLow: 20, bandHigh: 40 })).tier).toBe(
      'needs_review',
    );
  });

  it('gives no verdict on too little work, and compliance beats everything', () => {
    expect(pickTier(tierInputs({ lowN: true, bandLow: 10, bandHigh: 20, gold: 10 })).tier).toBe(
      'provisional',
    );
    expect(pickTier(tierInputs({ lowN: true, complianceBreach: true })).tier).toBe(
      'do_not_restaff',
    );
    expect(pickTier(tierInputs({ complianceBreach: true })).tier).toBe('do_not_restaff');
  });
});

describe('scoreAssignment', () => {
  it('puts a strong expert with plenty of work at re-staff priority', () => {
    const result = scoreAssignment(strong(), prior);
    expect(result.tier).toBe('restaff_priority');
    expect(result.reasonCodes).toEqual([]);
    expect(result.bandLow).toBeGreaterThanOrEqual(85);
    expect(result.bandLow).toBeLessThanOrEqual(result.composite);
    expect(result.bandHigh).toBeGreaterThanOrEqual(result.composite);
    expect(result.dimensions.gold_accuracy.shrunk).toBeGreaterThanOrEqual(90);
  });

  it('shrinks toward the project mean: same perfect record, fewer tasks, lower score', () => {
    const many = scoreAssignment(strong(), prior);
    const few = scoreAssignment(
      strong({
        gold: { items: 10, correct: 10 },
        reviewerScores: repeat(5, 5),
        aiDepthScores: repeat(5, 5),
        tasks: { closed: 10, onTime: 10, abandoned: 0 },
        responseHours: repeat(2, 10),
        submitted: 10,
        activeDays: 8,
        aiHumanPairs: repeat({ ai: 5, human: 5 }, 5),
      }),
      prior,
    );
    expect(few.composite).toBeLessThan(many.composite);
    expect(few.bandHigh - few.bandLow).toBeGreaterThan(many.bandHigh - many.bandLow);
    expect(few.dimensions.reviewer_score.shrunk).toBeCloseTo((10 * 70 + 5 * 100) / 15, 1);
  });

  it('says do not re-staff for weak work at volume, with reasons', () => {
    const result = scoreAssignment(weak(), prior);
    expect(result.tier).toBe('do_not_restaff');
    expect(result.reasonCodes).toEqual(
      expect.arrayContaining(['LOW_GOLD', 'MISSED_DEADLINE', 'SLOW_RESPONSE']),
    );
  });

  it('late joiner: same raw rates, fewer days and tasks → Provisional, not Do not re-staff', () => {
    const late = scoreAssignment(
      weak({
        gold: { items: 4, correct: 2 },
        reviewerScores: repeat(2, 4),
        aiDepthScores: repeat(2, 4),
        tasks: { closed: 4, onTime: 2, abandoned: 0 },
        responseHours: repeat(40, 4),
        submitted: 4,
        activeDays: 5,
        joinedLate: true,
        thinInput: { flagged: 0, assessed: 4 },
        aiHumanPairs: repeat({ ai: 2, human: 2 }, 4),
      }),
      prior,
    );
    expect(late.tier).toBe('provisional');
    expect(late.reasonCodes).toEqual(expect.arrayContaining(['LOW_N', 'LATE_JOIN_ADJ']));
    expect(late.reasonCodes).not.toContain('COMPLIANCE');
  });

  it('judges a late joiner per active day, not per project day', () => {
    // Same pace as peers over a shorter window: throughput isn't penalised.
    const late = scoreAssignment(
      strong({ submitted: 10, activeDays: 10, joinedLate: true }),
      prior,
    );
    expect(late.dimensions.throughput.observed).toBe(80);
    expect(late.reasonCodes).toContain('LATE_JOIN_ADJ');
  });

  it('makes a compliance breach do not re-staff, even for strong or thin evidence', () => {
    const breach = scoreAssignment(strong({ complianceBreach: true }), prior);
    expect(breach.tier).toBe('do_not_restaff');
    expect(breach.reasonCodes).toContain('COMPLIANCE');
    const earlyBreach = scoreAssignment(
      strong({ complianceBreach: true, gold: { items: 2, correct: 2 } }),
      prior,
    );
    expect(earlyBreach.tier).toBe('do_not_restaff');
  });

  it('flags thin input when the AI marks half or more of the work', () => {
    const result = scoreAssignment(
      weak({ thinInput: { flagged: 16, assessed: 20 }, aiDepthScores: repeat(1, 20) }),
      prior,
    );
    expect(result.reasonCodes).toContain('THIN_INPUT');
    expect(result.tier).toBe('do_not_restaff');
  });

  it('sends a judge-human conflict to review', () => {
    const result = scoreAssignment(
      strong({ aiHumanPairs: repeat({ ai: 2, human: 4.5 }, 20) }),
      prior,
    );
    expect(result.reasonCodes).toContain('JUDGE_HUMAN_CONFLICT');
    expect(result.tier).toBe('needs_review');
  });

  it('sends reviewer disagreement (alpha < 0.667) to review', () => {
    const result = scoreAssignment(strong({ reviewerAlpha: 0.5 }), prior);
    expect(result.reasonCodes).toContain('REVIEWER_DISAGREE');
    expect(result.tier).toBe('needs_review');
  });

  it('refuses impossible evidence', () => {
    expect(() => scoreAssignment(strong({ gold: { items: 2, correct: 3 } }), prior)).toThrow(
      RangeError,
    );
    expect(() => scoreAssignment(strong({ reviewerScores: [0] }), prior)).toThrow(RangeError);
  });

  it('is deterministic', () => {
    expect(scoreAssignment(strong(), prior)).toEqual(scoreAssignment(strong(), prior));
  });
});

describe('effectiveTier', () => {
  it('lets a person override, except over a compliance breach', () => {
    expect(effectiveTier('eligible', null, false)).toBe('eligible');
    expect(effectiveTier('eligible', 'needs_review', false)).toBe('needs_review');
    expect(effectiveTier('do_not_restaff', 'eligible', true)).toBe('do_not_restaff');
  });
});

describe('agreement', () => {
  it('computes Cohen’s kappa: perfect, chance and a textbook case', () => {
    expect(cohensKappa(repeat({ a: true, b: true }, 3).concat({ a: false, b: false })).kappa).toBe(
      1,
    );
    // 20 yes/yes, 5 yes/no, 10 no/yes, 15 no/no: po 0.7, pe 0.5, kappa 0.4.
    const pairs = [
      ...repeat({ a: true, b: true }, 20),
      ...repeat({ a: true, b: false }, 5),
      ...repeat({ a: false, b: true }, 10),
      ...repeat({ a: false, b: false }, 15),
    ];
    const result = cohensKappa(pairs);
    expect(result.kappa).toBeCloseTo(0.4, 5);
    expect(result.observed).toBeCloseTo(0.7);
    expect(result.expected).toBeCloseTo(0.5);
    expect(cohensKappa([]).n).toBe(0);
  });

  it('trusts the judge at κ ≥ 0.6 on enough labels', () => {
    expect(judgeTrust(0.6, 250)).toMatchObject({
      trusted: true,
      enoughLabels: true,
      provisional: false,
      badge: 'Trusted (κ ≥ 0.6)',
    });
    expect(judgeTrust(0.59, 250)).toMatchObject({
      trusted: false,
      provisional: false,
      badge: 'Not trusted (κ < 0.6)',
    });
  });

  // Compliance C9: below the label threshold the judge is provisional, never trusted.
  it('calls the judge provisional, not trusted, below 200 labels, whatever κ is', () => {
    const few = judgeTrust(0.8, 16);
    expect(few).toMatchObject({
      trusted: false,
      enoughLabels: false,
      provisional: true,
      badge: 'Provisional (16 of 200 labels)',
    });
    expect(few.summary).toContain('16 labels');
    expect(few.summary).not.toMatch(/trusted for this project: yes/);
    expect(judgeTrust(0.8, 199).trusted).toBe(false);
    expect(judgeTrust(0.8, 200).trusted).toBe(true);
  });

  it('measures the mean AI-vs-human gap', () => {
    expect(judgeHumanGap([])).toBeNull();
    expect(
      judgeHumanGap([
        { ai: 2, human: 4 },
        { ai: 5, human: 5 },
      ]),
    ).toBe(1);
  });
});

describe('ranking hooks', () => {
  it('writes the reason ops sees', () => {
    expect(
      pastPerformanceReason({
        tier: 'restaff_priority',
        projectName: 'Oncology review',
        score: 90,
        tasks: 12,
      }),
    ).toBe('Strong on Oncology review (4.6/5, 12 tasks)');
    expect(
      pastPerformanceReason({ tier: 'provisional', projectName: 'X', score: 50, tasks: 1 }),
    ).toBe('Too early to judge on X (3.0/5, 1 task)');
  });

  it('boosts priority, excludes do-not, and leaves provisional alone', () => {
    expect(pastPerformanceBoost('restaff_priority')).toBeGreaterThan(0);
    expect(pastPerformanceBoost('do_not_restaff')).toBe('exclude');
    expect(pastPerformanceBoost('provisional')).toBe(0);
  });
});
