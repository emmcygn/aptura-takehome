/*
 * Analytic rubrics that ops designs for the AI assessor. Pure functions, no
 * I/O, safe in the browser. The design rules, with sources, are in
 * docs/quality-rubric.md:
 *
 * - Analytic, not holistic: each criterion is scored on its own scale, and
 *   every point on that scale has a descriptor saying what the work shows at
 *   that level (Brookhart 2013; Moskal & Leydens 2000).
 * - Descriptors describe what is observed, not a judgement word, so two
 *   raters reading one descriptor picture the same work.
 * - Criteria don't overlap: one flaw should cost points once (Popham 1997).
 * - Anchors are real exemplars tagged with the level they show for each
 *   criterion. They train the assessor and let ops calibrate it.
 * - Hard gates sit outside the weights: a tripped gate scores 0, the same
 *   way a compliance breach means "do not re-staff" in the re-staff tiers.
 */

export interface RubricLevel {
  score: number;
  descriptor: string;
}

export interface RubricCriterion {
  /** A lower-case identifier, e.g. `evidence_use`. */
  key: string;
  name: string;
  description: string;
  /** Percent of the overall score. All weights add up to 100. */
  weight: number;
  scaleMin: number;
  scaleMax: number;
  /** One descriptor for every point from `scaleMin` to `scaleMax`. */
  levels: RubricLevel[];
}

export interface RubricAnchor {
  key: string;
  title: string;
  /** The exemplar answer. Made up in every seed and test. */
  text: string;
  /** The level this anchor shows, for every criterion. */
  levels: Record<string, number>;
  /** Why it sits at those levels, for the people who read the rubric. */
  note: string;
}

export interface RubricGate {
  key: string;
  label: string;
  description: string;
  /**
   * Phrases that trip the gate in the offline fake assessor. Claude reads the
   * description instead. Optional.
   */
  signals: string[];
}

export interface RubricContent {
  /** What the expert was asked to do. */
  task: string;
  /** Overall 0–100 at or above which the work passes. */
  passMark: number;
  criteria: RubricCriterion[];
  anchors: RubricAnchor[];
  gates: RubricGate[];
}

export const RUBRIC_LIMITS = {
  criteria: 8,
  anchors: 12,
  gates: 6,
  /** Points on one scale, e.g. 0–5 is 6. */
  minLevels: 2,
  maxLevels: 7,
  name: 80,
  description: 500,
  descriptor: 400,
  task: 1000,
  anchorText: 4000,
  note: 500,
  signals: 10,
  signal: 60,
} as const;

/** Judgement words that say how good the work is without saying what it shows. */
export const VAGUE_WORDS = [
  'good',
  'bad',
  'adequate',
  'adequately',
  'poor',
  'poorly',
  'excellent',
  'satisfactory',
  'fair',
  'okay',
  'ok',
  'acceptable',
  'great',
  'nice',
  'weak',
  'strong',
  'sufficient',
  'decent',
  'appropriate',
  'appropriately',
] as const;

/** Content-word Jaccard at or above this between two criteria is a warning. */
export const OVERLAP_WARNING = 0.3;

export type RubricIssueCode =
  | 'no_criteria'
  | 'too_many'
  | 'too_long'
  | 'empty_text'
  | 'bad_key'
  | 'duplicate_key'
  | 'weights_sum'
  | 'weight_range'
  | 'bad_scale'
  | 'missing_descriptor'
  | 'extra_descriptor'
  | 'pass_mark'
  | 'anchor_level_missing'
  | 'anchor_level_range'
  | 'anchor_unknown_criterion'
  | 'vague_descriptor'
  | 'repeated_descriptor'
  | 'short_descriptor'
  | 'criteria_overlap'
  | 'few_anchors'
  | 'anchor_coverage';

export interface RubricIssue {
  code: RubricIssueCode;
  /** Where, e.g. `criteria.1.levels.3`. */
  path: string;
  message: string;
}

export interface RubricCheck {
  /** Block saving as ready, scoring and calibrating. */
  errors: RubricIssue[];
  /** Advice. The rubric still works. */
  warnings: RubricIssue[];
}

const KEY = /^[a-z][a-z0-9_]{0,39}$/;

const STOP_WORDS = new Set(
  (
    'a an and are as at be but by for from has have in is it its of on or that the this to was ' +
    'were will with which who what when where how not no all any each every some more most less ' +
    'than then there their they them it’s its into onto about over under one two three four five ' +
    'does do did can could should would may might must also only just very work answer expert ' +
    'level criterion shows show names gives makes uses use used'
  ).split(' '),
);

/** Lower-case words, without stop words or very short ones. */
export function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z][a-z'-]+/g) ?? [];
  return new Set(words.filter((word) => word.length > 3 && !STOP_WORDS.has(word)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** The vague words in one descriptor, in order, once each. */
export function vagueWordsIn(text: string): string[] {
  const words = new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
  return VAGUE_WORDS.filter((word) => words.has(word));
}

/** How much two criteria cover the same ground, 0 to 1. */
export function criterionOverlap(a: RubricCriterion, b: RubricCriterion): number {
  const words = (c: RubricCriterion) =>
    contentWords(
      [c.name, c.description, ...c.levels.map(({ descriptor }) => descriptor)].join(' '),
    );
  return Math.round(jaccard(words(a), words(b)) * 100) / 100;
}

const levelRange = (c: Pick<RubricCriterion, 'scaleMin' | 'scaleMax'>) =>
  Array.from({ length: c.scaleMax - c.scaleMin + 1 }, (_, index) => c.scaleMin + index);

/** Every problem with a rubric, errors first. Never throws. */
export function validateRubric(content: RubricContent): RubricCheck {
  const errors: RubricIssue[] = [];
  const warnings: RubricIssue[] = [];
  const error = (code: RubricIssueCode, path: string, message: string) =>
    errors.push({ code, path, message });
  const warn = (code: RubricIssueCode, path: string, message: string) =>
    warnings.push({ code, path, message });
  const text = (value: string, path: string, label: string, max: number) => {
    if (value.trim() === '') error('empty_text', path, `${label} is empty.`);
    else if (value.length > max) error('too_long', path, `${label} is over ${max} characters.`);
  };

  text(content.task, 'task', 'The task', RUBRIC_LIMITS.task);
  if (!Number.isFinite(content.passMark) || content.passMark < 1 || content.passMark > 100) {
    error('pass_mark', 'passMark', 'The pass mark must be from 1 to 100.');
  }

  const { criteria } = content;
  if (criteria.length === 0) error('no_criteria', 'criteria', 'Add at least one criterion.');
  if (criteria.length > RUBRIC_LIMITS.criteria) {
    error('too_many', 'criteria', `Use at most ${RUBRIC_LIMITS.criteria} criteria.`);
  }
  const keys = new Set<string>();
  criteria.forEach((criterion, index) => {
    const at = `criteria.${index}`;
    const label = criterion.name.trim() || `Criterion ${index + 1}`;
    if (!KEY.test(criterion.key)) {
      error('bad_key', `${at}.key`, `${label}: the key must be lower-case letters, digits or _.`);
    } else if (keys.has(criterion.key)) {
      error(
        'duplicate_key',
        `${at}.key`,
        `${label}: another criterion has the key ${criterion.key}.`,
      );
    }
    keys.add(criterion.key);
    text(criterion.name, `${at}.name`, `Criterion ${index + 1}'s name`, RUBRIC_LIMITS.name);
    text(
      criterion.description,
      `${at}.description`,
      `${label}'s description`,
      RUBRIC_LIMITS.description,
    );
    if (!Number.isInteger(criterion.weight) || criterion.weight < 1 || criterion.weight > 100) {
      error(
        'weight_range',
        `${at}.weight`,
        `${label}: the weight must be a whole number from 1 to 100.`,
      );
    }
    const span = criterion.scaleMax - criterion.scaleMin + 1;
    if (
      !Number.isInteger(criterion.scaleMin) ||
      !Number.isInteger(criterion.scaleMax) ||
      criterion.scaleMin < 0 ||
      criterion.scaleMin > 1 ||
      span < RUBRIC_LIMITS.minLevels ||
      span > RUBRIC_LIMITS.maxLevels
    ) {
      error(
        'bad_scale',
        `${at}.scale`,
        `${label}: the scale must start at 0 or 1 and have ${RUBRIC_LIMITS.minLevels} to ${RUBRIC_LIMITS.maxLevels} points.`,
      );
      return;
    }
    const byScore = new Map<number, string>();
    for (const level of criterion.levels) {
      if (level.score < criterion.scaleMin || level.score > criterion.scaleMax) {
        error(
          'extra_descriptor',
          `${at}.levels`,
          `${label}: level ${level.score} is outside the ${criterion.scaleMin}–${criterion.scaleMax} scale.`,
        );
      } else if (level.descriptor.trim() !== '') {
        byScore.set(level.score, level.descriptor);
      }
    }
    for (const score of levelRange(criterion)) {
      const descriptor = byScore.get(score);
      const path = `${at}.levels.${score}`;
      if (descriptor === undefined) {
        error('missing_descriptor', path, `${label}: level ${score} has no descriptor.`);
        continue;
      }
      if (descriptor.length > RUBRIC_LIMITS.descriptor) {
        error(
          'too_long',
          path,
          `${label}: level ${score}'s descriptor is over ${RUBRIC_LIMITS.descriptor} characters.`,
        );
      }
      const vague = vagueWordsIn(descriptor);
      if (vague.length > 0) {
        warn(
          'vague_descriptor',
          path,
          `${label}, level ${score}: “${vague.join('”, “')}” says how good it is, not what the work shows. Name what a reviewer would see.`,
        );
      }
      if ((descriptor.match(/\S+/g) ?? []).length < 4) {
        warn(
          'short_descriptor',
          path,
          `${label}, level ${score}: say more than a few words about what the work shows.`,
        );
      }
    }
    const seen = new Map<string, number>();
    for (const [score, descriptor] of [...byScore.entries()].sort(([a], [b]) => a - b)) {
      const normal = descriptor.trim().toLowerCase();
      const earlier = seen.get(normal);
      if (earlier !== undefined) {
        warn(
          'repeated_descriptor',
          `${at}.levels.${score}`,
          `${label}: levels ${earlier} and ${score} have the same descriptor, so raters can't tell them apart.`,
        );
      }
      seen.set(normal, score);
    }
  });

  const total = criteria.reduce((sum, { weight }) => sum + weight, 0);
  if (criteria.length > 0 && total !== 100) {
    error('weights_sum', 'criteria', `The weights add up to ${total}. They must add up to 100.`);
  }

  for (let i = 0; i < criteria.length; i += 1) {
    for (let j = i + 1; j < criteria.length; j += 1) {
      const a = criteria[i];
      const b = criteria[j];
      if (a === undefined || b === undefined) continue;
      const overlap = criterionOverlap(a, b);
      if (overlap >= OVERLAP_WARNING) {
        warn(
          'criteria_overlap',
          `criteria.${j}`,
          `${a.name} and ${b.name} share ${Math.round(overlap * 100)}% of their key words, so one flaw may cost points twice. Make each criterion about one thing.`,
        );
      }
    }
  }

  const byKey = new Map(criteria.map((criterion) => [criterion.key, criterion]));
  if (content.anchors.length > RUBRIC_LIMITS.anchors) {
    error('too_many', 'anchors', `Use at most ${RUBRIC_LIMITS.anchors} anchors.`);
  }
  const anchorKeys = new Set<string>();
  content.anchors.forEach((anchor, index) => {
    const at = `anchors.${index}`;
    const label = anchor.title.trim() || `Anchor ${index + 1}`;
    if (!KEY.test(anchor.key))
      error('bad_key', `${at}.key`, `${label}: the key must be lower-case letters, digits or _.`);
    else if (anchorKeys.has(anchor.key))
      error('duplicate_key', `${at}.key`, `${label}: another anchor has the key ${anchor.key}.`);
    anchorKeys.add(anchor.key);
    text(anchor.title, `${at}.title`, `Anchor ${index + 1}'s title`, RUBRIC_LIMITS.name);
    text(anchor.text, `${at}.text`, `${label}'s text`, RUBRIC_LIMITS.anchorText);
    if (anchor.note.length > RUBRIC_LIMITS.note) {
      error('too_long', `${at}.note`, `${label}'s note is over ${RUBRIC_LIMITS.note} characters.`);
    }
    for (const key of Object.keys(anchor.levels)) {
      if (!byKey.has(key)) {
        error(
          'anchor_unknown_criterion',
          `${at}.levels.${key}`,
          `${label} has a level for ${key}, which isn't a criterion.`,
        );
      }
    }
    for (const criterion of criteria) {
      const level = anchor.levels[criterion.key];
      if (level === undefined) {
        error(
          'anchor_level_missing',
          `${at}.levels.${criterion.key}`,
          `${label}: pick its level for ${criterion.name}.`,
        );
      } else if (
        !Number.isInteger(level) ||
        level < criterion.scaleMin ||
        level > criterion.scaleMax
      ) {
        error(
          'anchor_level_range',
          `${at}.levels.${criterion.key}`,
          `${label}: its ${criterion.name} level must be from ${criterion.scaleMin} to ${criterion.scaleMax}.`,
        );
      }
    }
  });
  if (content.anchors.length < 2) {
    warn(
      'few_anchors',
      'anchors',
      'Add at least two anchors, a strong and a weak one, so the assessor can be calibrated.',
    );
  } else {
    for (const criterion of criteria) {
      const levels = content.anchors
        .map((anchor) => anchor.levels[criterion.key])
        .filter((level): level is number => level !== undefined);
      if (levels.length === 0) continue;
      const low = Math.min(...levels);
      const high = Math.max(...levels);
      if (high - low < (criterion.scaleMax - criterion.scaleMin) / 2) {
        warn(
          'anchor_coverage',
          `criteria.${criteria.indexOf(criterion)}`,
          `${criterion.name}: the anchors only show levels ${low}–${high}. Add one near each end of the ${criterion.scaleMin}–${criterion.scaleMax} scale.`,
        );
      }
    }
  }

  if (content.gates.length > RUBRIC_LIMITS.gates) {
    error('too_many', 'gates', `Use at most ${RUBRIC_LIMITS.gates} hard gates.`);
  }
  const gateKeys = new Set<string>();
  content.gates.forEach((gate, index) => {
    const at = `gates.${index}`;
    const label = gate.label.trim() || `Gate ${index + 1}`;
    if (!KEY.test(gate.key))
      error('bad_key', `${at}.key`, `${label}: the key must be lower-case letters, digits or _.`);
    else if (gateKeys.has(gate.key) || keys.has(gate.key)) {
      error('duplicate_key', `${at}.key`, `${label}: the key ${gate.key} is already used.`);
    }
    gateKeys.add(gate.key);
    text(gate.label, `${at}.label`, `Gate ${index + 1}'s label`, RUBRIC_LIMITS.name);
    text(
      gate.description,
      `${at}.description`,
      `${label}'s description`,
      RUBRIC_LIMITS.description,
    );
    if (gate.signals.length > RUBRIC_LIMITS.signals) {
      error(
        'too_many',
        `${at}.signals`,
        `${label}: use at most ${RUBRIC_LIMITS.signals} signal phrases.`,
      );
    }
    if (
      gate.signals.some((signal) => signal.trim() === '' || signal.length > RUBRIC_LIMITS.signal)
    ) {
      error(
        'too_long',
        `${at}.signals`,
        `${label}: each signal phrase must be 1 to ${RUBRIC_LIMITS.signal} characters.`,
      );
    }
  });

  return { errors, warnings };
}

/* ---- Scoring ---------------------------------------------------------- */

export interface RubricScore {
  /** Weighted, 0–100. Zero when a gate tripped. */
  overall: number;
  pass: boolean;
  gatesTripped: string[];
  /** Per criterion, 0–100. */
  normalized: Record<string, number>;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * The overall score: each level as a share of its scale, weighted. Any
 * tripped gate makes it 0 and a fail, whatever the levels say.
 */
export function scoreRubric(
  content: Pick<RubricContent, 'criteria' | 'passMark'>,
  levels: Readonly<Record<string, number>>,
  gatesTripped: readonly string[] = [],
): RubricScore {
  const normalized: Record<string, number> = {};
  let overall = 0;
  for (const criterion of content.criteria) {
    const level = levels[criterion.key];
    if (level === undefined) throw new Error(`rubric: no level for ${criterion.key}`);
    const share = (level - criterion.scaleMin) / (criterion.scaleMax - criterion.scaleMin);
    normalized[criterion.key] = round1(share * 100);
    overall += share * criterion.weight;
  }
  const gated = gatesTripped.length > 0;
  const score = gated ? 0 : round1(overall);
  return {
    overall: score,
    pass: !gated && score >= content.passMark,
    gatesTripped: [...gatesTripped],
    normalized,
  };
}

/* ---- Calibration -------------------------------------------------------- */

export interface CalibrationInput {
  anchorKey: string;
  levels: Readonly<Record<string, number>>;
  gatesTripped: readonly string[];
}

export interface CalibrationCell {
  criterion: string;
  expected: number;
  got: number;
  /** got − expected, in levels. */
  diff: number;
}

export interface CalibrationReport {
  anchors: {
    anchorKey: string;
    title: string;
    cells: CalibrationCell[];
    expectedOverall: number;
    gotOverall: number;
    /** True when any criterion is off by two levels or more, or a gate tripped. */
    flagged: boolean;
    gatesTripped: string[];
  }[];
  criteria: {
    key: string;
    name: string;
    /** Share of anchors on exactly the anchor's level, 0–100. */
    exact: number;
    /** Share within one level, 0–100. */
    adjacent: number;
    /** Mean got − expected. Positive means the assessor is more lenient than the anchors. */
    bias: number;
    advice: string | null;
  }[];
  exact: number;
  adjacent: number;
  /** Mean |got − expected| in levels, over every cell. */
  meanAbsDiff: number;
}

/**
 * Where the assessor disagrees with the anchors' levels, and what that says
 * about the rubric. Exact and adjacent agreement are the usual measures for
 * scored rubrics (Jonsson & Svingby 2007): adjacent ≥ 90% is the usual bar.
 */
export function calibrationReport(
  content: RubricContent,
  results: readonly CalibrationInput[],
): CalibrationReport {
  const anchors = results.flatMap((result) => {
    const anchor = content.anchors.find(({ key }) => key === result.anchorKey);
    if (anchor === undefined) return [];
    const cells = content.criteria.map((criterion): CalibrationCell => {
      const expected = anchor.levels[criterion.key] ?? criterion.scaleMin;
      const got = result.levels[criterion.key] ?? criterion.scaleMin;
      return { criterion: criterion.key, expected, got, diff: got - expected };
    });
    const expectedOverall = scoreRubric(content, anchor.levels).overall;
    const gotOverall = scoreRubric(content, result.levels, result.gatesTripped).overall;
    return [
      {
        anchorKey: anchor.key,
        title: anchor.title,
        cells,
        expectedOverall,
        gotOverall,
        flagged: cells.some(({ diff }) => Math.abs(diff) >= 2) || result.gatesTripped.length > 0,
        gatesTripped: [...result.gatesTripped],
      },
    ];
  });
  const share = (count: number, total: number) => (total === 0 ? 0 : round1((100 * count) / total));
  const criteria = content.criteria.map((criterion) => {
    const cells = anchors.flatMap(({ cells }) =>
      cells.filter((cell) => cell.criterion === criterion.key),
    );
    const bias =
      cells.length === 0
        ? 0
        : round1(cells.reduce((sum, { diff }) => sum + diff, 0) / cells.length);
    const adjacent = share(cells.filter(({ diff }) => Math.abs(diff) <= 1).length, cells.length);
    let advice: string | null = null;
    if (cells.length > 0 && bias >= 0.75) {
      advice = `The assessor scores ${criterion.name} higher than your anchors. Make the top descriptors ask for something specific the anchors lack.`;
    } else if (cells.length > 0 && bias <= -0.75) {
      advice = `The assessor scores ${criterion.name} lower than your anchors. Check the lower descriptors don't describe work your anchors would pass.`;
    } else if (cells.length > 0 && adjacent < 90) {
      advice = `The assessor and your anchors disagree on ${criterion.name} in both directions. Neighbouring descriptors may be too alike to tell apart.`;
    }
    return {
      key: criterion.key,
      name: criterion.name,
      exact: share(cells.filter(({ diff }) => diff === 0).length, cells.length),
      adjacent,
      bias,
      advice,
    };
  });
  const all = anchors.flatMap(({ cells }) => cells);
  return {
    anchors,
    criteria,
    exact: share(all.filter(({ diff }) => diff === 0).length, all.length),
    adjacent: share(all.filter(({ diff }) => Math.abs(diff) <= 1).length, all.length),
    meanAbsDiff:
      all.length === 0
        ? 0
        : Math.round((100 * all.reduce((sum, { diff }) => sum + Math.abs(diff), 0)) / all.length) /
          100,
  };
}

/** An empty level list for a scale, ready to fill in. */
export function blankLevels(scaleMin: number, scaleMax: number): RubricLevel[] {
  return levelRange({ scaleMin, scaleMax }).map((score) => ({ score, descriptor: '' }));
}

/* ---- W4's built-in rubric --------------------------------------------- */

/**
 * The rubric the re-staff tiers' AI assessor has always used
 * (`rubric-v1`: accuracy, depth, clarity, instruction following, 1–5), now
 * with a descriptor for every level so Claude reads the same rubric ops does.
 */
export const BUILT_IN_RUBRIC: RubricContent = {
  task: 'Review a section of a clinical trial protocol and say what needs to change.',
  passMark: 50,
  criteria: [
    {
      key: 'accuracy',
      name: 'Accuracy',
      description: 'Are the facts and judgements correct, and do they match the reference answer?',
      weight: 25,
      scaleMin: 1,
      scaleMax: 5,
      levels: [
        {
          score: 1,
          descriptor: 'States facts that are wrong, or misses every issue in the reference answer.',
        },
        {
          score: 2,
          descriptor: 'Finds one real issue but also asserts something incorrect or unsupported.',
        },
        {
          score: 3,
          descriptor: 'Finds about half of the reference issues with no factual errors.',
        },
        {
          score: 4,
          descriptor:
            'Finds most reference issues correctly; any gap is minor and stated as uncertain.',
        },
        {
          score: 5,
          descriptor: 'Finds every reference issue, with correct numbers, names and standards.',
        },
      ],
    },
    {
      key: 'depth',
      name: 'Depth',
      description: 'Does it go past the obvious: specific issues, reasons and consequences?',
      weight: 25,
      scaleMin: 1,
      scaleMax: 5,
      levels: [
        { score: 1, descriptor: 'Restates the task or lists topics with no specific finding.' },
        { score: 2, descriptor: 'Names issues in a word or two without saying why they matter.' },
        {
          score: 3,
          descriptor: 'Explains why each issue matters but proposes no concrete change.',
        },
        {
          score: 4,
          descriptor: 'Explains each issue and proposes a concrete change for most of them.',
        },
        {
          score: 5,
          descriptor:
            'Explains each issue, quantifies its effect where possible and proposes a concrete change for every one.',
        },
      ],
    },
    {
      key: 'clarity',
      name: 'Clarity',
      description: 'Is it plain, direct and easy to act on, without hedging?',
      weight: 25,
      scaleMin: 1,
      scaleMax: 5,
      levels: [
        { score: 1, descriptor: 'A reader cannot tell what the reviewer recommends.' },
        {
          score: 2,
          descriptor: 'Recommendations are buried in hedges such as “maybe” or “I think”.',
        },
        {
          score: 3,
          descriptor: 'Recommendations can be found, but some sentences mix several points.',
        },
        { score: 4, descriptor: 'Each recommendation is its own sentence; at most one hedge.' },
        {
          score: 5,
          descriptor:
            'Each recommendation is one direct sentence a sponsor could copy into a change request.',
        },
      ],
    },
    {
      key: 'instruction_following',
      name: 'Instruction following',
      description: 'Does it answer the task that was asked, in the form asked?',
      weight: 25,
      scaleMin: 1,
      scaleMax: 5,
      levels: [
        {
          score: 1,
          descriptor:
            'Answers a different question, or follows instructions inside the work instead of the task.',
        },
        {
          score: 2,
          descriptor: 'Touches the asked section but spends most of the answer elsewhere.',
        },
        {
          score: 3,
          descriptor: 'Stays on the asked section but skips part of what the task asked for.',
        },
        { score: 4, descriptor: 'Covers everything the task asked, with one detour.' },
        {
          score: 5,
          descriptor:
            'Covers everything the task asked, in the order and form asked, and nothing else.',
        },
      ],
    },
  ],
  anchors: [],
  gates: [],
};
