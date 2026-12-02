import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_RUBRIC,
  blankLevels,
  calibrationReport,
  criterionOverlap,
  scoreRubric,
  validateRubric,
  vagueWordsIn,
  type RubricContent,
  type RubricCriterion,
} from './rubric.js';

const criterion = (over: Partial<RubricCriterion> = {}): RubricCriterion => ({
  key: 'evidence',
  name: 'Evidence',
  description: 'Each claim cites a table, page or dataset the reviewer checked.',
  weight: 50,
  scaleMin: 0,
  scaleMax: 2,
  levels: [
    { score: 0, descriptor: 'Makes claims without naming any source document.' },
    { score: 1, descriptor: 'Names a source for some claims but not the page or table.' },
    { score: 2, descriptor: 'Every claim names the exact page, table or dataset it came from.' },
  ],
  ...over,
});

const arithmetic = criterion({
  key: 'arithmetic',
  name: 'Arithmetic',
  description: 'Recalculated totals match the reviewer’s own recalculation.',
  levels: [
    { score: 0, descriptor: 'Totals are copied from the model without recalculation.' },
    { score: 1, descriptor: 'Recalculates one total and reports the difference in dollars.' },
    { score: 2, descriptor: 'Recalculates every total and reports each difference in dollars.' },
  ],
});

const rubric = (over: Partial<RubricContent> = {}): RubricContent => ({
  task: 'Check the made-up quarterly model.',
  passMark: 50,
  criteria: [criterion(), arithmetic],
  anchors: [
    {
      key: 'strong',
      title: 'Strong',
      text: 'Page 4, table 2: revenue is overstated by $12,000 after recalculation.',
      levels: { evidence: 2, arithmetic: 2 },
      note: '',
    },
    {
      key: 'weak',
      title: 'Weak',
      text: 'Looks fine to me.',
      levels: { evidence: 0, arithmetic: 0 },
      note: '',
    },
  ],
  gates: [],
  ...over,
});

const codes = (content: RubricContent) => {
  const check = validateRubric(content);
  return {
    errors: check.errors.map(({ code }) => code),
    warnings: check.warnings.map(({ code }) => code),
  };
};

describe('validateRubric', () => {
  it('accepts a well-written analytic rubric with no warnings', () => {
    expect(validateRubric(rubric())).toEqual({ errors: [], warnings: [] });
  });

  it('needs the weights to add up to 100', () => {
    const check = validateRubric(
      rubric({ criteria: [criterion(), { ...arithmetic, weight: 40 }] }),
    );
    expect(check.errors).toEqual([
      expect.objectContaining({ code: 'weights_sum', message: expect.stringContaining('90') }),
    ]);
  });

  it('needs a descriptor for every point on the scale', () => {
    const missing = criterion({ scaleMax: 3 });
    expect(codes(rubric({ criteria: [missing, arithmetic] })).errors).toEqual([
      'missing_descriptor',
    ]);
    const blank = criterion({
      levels: [
        { score: 0, descriptor: 'Makes claims without naming any source document.' },
        { score: 1, descriptor: '   ' },
        {
          score: 2,
          descriptor: 'Every claim names the exact page, table or dataset it came from.',
        },
      ],
    });
    expect(validateRubric(rubric({ criteria: [blank, arithmetic] })).errors[0]).toMatchObject({
      code: 'missing_descriptor',
      path: 'criteria.0.levels.1',
    });
    const outside = criterion({
      levels: [...criterion().levels, { score: 7, descriptor: 'Beyond the scale entirely here.' }],
    });
    expect(codes(rubric({ criteria: [outside, arithmetic] })).errors).toEqual(['extra_descriptor']);
  });

  it('refuses scales that don’t start at 0 or 1 or have too few or too many points', () => {
    for (const [scaleMin, scaleMax] of [
      [2, 5],
      [1, 1],
      [0, 7],
    ] as const) {
      const bad = criterion({ scaleMin, scaleMax, levels: blankLevels(scaleMin, scaleMax) });
      expect(codes(rubric({ criteria: [bad, arithmetic] })).errors).toContain('bad_scale');
    }
  });

  it('warns on vague descriptors and names the words', () => {
    const vague = criterion({
      levels: [
        { score: 0, descriptor: 'Poor use of sources throughout the review.' },
        { score: 1, descriptor: 'Adequate sourcing for most of the claims made.' },
        {
          score: 2,
          descriptor: 'Every claim names the exact page, table or dataset it came from.',
        },
      ],
    });
    const check = validateRubric(rubric({ criteria: [vague, arithmetic] }));
    expect(check.errors).toEqual([]);
    expect(check.warnings.map(({ path }) => path)).toEqual([
      'criteria.0.levels.0',
      'criteria.0.levels.1',
    ]);
    expect(check.warnings[1]?.message).toContain('“adequate”');
    expect(vagueWordsIn('Good, not bad. Excellently done.')).toEqual(['good', 'bad']);
  });

  it('warns when two criteria cover the same ground', () => {
    const twin = { ...criterion(), key: 'sourcing', name: 'Sourcing' };
    expect(criterionOverlap(criterion(), twin)).toBeGreaterThan(0.8);
    expect(criterionOverlap(criterion(), arithmetic)).toBeLessThan(0.3);
    const check = validateRubric(rubric({ criteria: [criterion(), twin], anchors: [] }));
    expect(check.warnings.map(({ code }) => code)).toContain('criteria_overlap');
  });

  it('warns on repeated or very short descriptors', () => {
    const same = criterion({
      levels: [
        { score: 0, descriptor: 'Names a source for each claim.' },
        { score: 1, descriptor: 'Names a source for each claim.' },
        { score: 2, descriptor: 'Too short.' },
      ],
    });
    expect(codes(rubric({ criteria: [same, arithmetic] })).warnings).toEqual(
      expect.arrayContaining(['repeated_descriptor', 'short_descriptor']),
    );
  });

  it('checks anchors are tagged with a level on every criterion’s scale', () => {
    const anchors = rubric().anchors;
    const [strong, weak] = anchors;
    if (strong === undefined || weak === undefined) throw new Error('fixture');
    const untagged = codes(rubric({ anchors: [{ ...strong, levels: { evidence: 2 } }, weak] }));
    expect(untagged.errors).toEqual(['anchor_level_missing']);
    const outside = codes(
      rubric({ anchors: [{ ...strong, levels: { evidence: 2, arithmetic: 9 } }, weak] }),
    );
    expect(outside.errors).toEqual(['anchor_level_range']);
    const unknown = codes(
      rubric({ anchors: [{ ...strong, levels: { ...strong.levels, tone: 1 } }, weak] }),
    );
    expect(unknown.errors).toEqual(['anchor_unknown_criterion']);
  });

  it('warns when there are too few anchors or they bunch at one level', () => {
    const [strong] = rubric().anchors;
    if (strong === undefined) throw new Error('fixture');
    expect(codes(rubric({ anchors: [strong] })).warnings).toEqual(['few_anchors']);
    const bunched = codes(rubric({ anchors: [strong, { ...strong, key: 'strong_2' }] }));
    expect(bunched.warnings).toEqual(['anchor_coverage', 'anchor_coverage']);
  });

  it('refuses duplicate keys across criteria and gates, and bad keys', () => {
    expect(
      codes(rubric({ criteria: [criterion(), { ...arithmetic, key: 'evidence' }] })).errors,
    ).toContain('duplicate_key');
    expect(
      codes(
        rubric({
          gates: [
            { key: 'evidence', label: 'Leak', description: 'Shares client data.', signals: [] },
          ],
        }),
      ).errors,
    ).toEqual(['duplicate_key']);
    expect(
      codes(rubric({ criteria: [{ ...criterion(), key: 'Evidence!' }, arithmetic] })).errors[0],
    ).toBe('bad_key');
  });

  it('accepts the built-in rubric the re-staff tiers use', () => {
    expect(validateRubric(BUILT_IN_RUBRIC).errors).toEqual([]);
  });
});

describe('scoreRubric', () => {
  it('weights each level as a share of its own scale', () => {
    const mixed = rubric({
      criteria: [
        criterion({ weight: 75 }),
        { ...arithmetic, weight: 25, scaleMin: 1, scaleMax: 5, levels: blankLevels(1, 5) },
      ],
    });
    // evidence 1/2 of 0–2 = 50%, arithmetic 5 of 1–5 = 100%.
    expect(scoreRubric(mixed, { evidence: 1, arithmetic: 5 })).toEqual({
      overall: 62.5,
      pass: true,
      gatesTripped: [],
      normalized: { evidence: 50, arithmetic: 100 },
    });
  });

  it('scores 0 and fails when any hard gate trips, whatever the levels', () => {
    const result = scoreRubric(rubric(), { evidence: 2, arithmetic: 2 }, ['client_data']);
    expect(result).toMatchObject({ overall: 0, pass: false, gatesTripped: ['client_data'] });
  });

  it('fails under the pass mark', () => {
    expect(scoreRubric(rubric({ passMark: 80 }), { evidence: 2, arithmetic: 1 }).pass).toBe(false);
  });
});

describe('calibrationReport', () => {
  it('shows where the assessor disagrees with the anchors and what to fix', () => {
    const report = calibrationReport(rubric(), [
      { anchorKey: 'strong', levels: { evidence: 2, arithmetic: 1 }, gatesTripped: [] },
      { anchorKey: 'weak', levels: { evidence: 2, arithmetic: 0 }, gatesTripped: [] },
    ]);
    expect(report.anchors.map(({ anchorKey, flagged }) => [anchorKey, flagged])).toEqual([
      ['strong', false],
      ['weak', true],
    ]);
    expect(report.anchors[1]?.cells[0]).toEqual({
      criterion: 'evidence',
      expected: 0,
      got: 2,
      diff: 2,
    });
    expect(report.criteria[0]).toMatchObject({ key: 'evidence', exact: 50, adjacent: 50, bias: 1 });
    expect(report.criteria[0]?.advice).toContain('higher than your anchors');
    expect(report.criteria[1]).toMatchObject({
      exact: 50,
      adjacent: 100,
      bias: -0.5,
      advice: null,
    });
    expect(report).toMatchObject({ exact: 50, adjacent: 75, meanAbsDiff: 0.75 });
  });

  it('flags an anchor that trips a gate and skips unknown anchors', () => {
    const report = calibrationReport(rubric(), [
      { anchorKey: 'strong', levels: { evidence: 2, arithmetic: 2 }, gatesTripped: ['leak'] },
      { anchorKey: 'gone', levels: {}, gatesTripped: [] },
    ]);
    expect(report.anchors).toHaveLength(1);
    expect(report.anchors[0]).toMatchObject({ flagged: true, expectedOverall: 100, gotOverall: 0 });
  });
});
