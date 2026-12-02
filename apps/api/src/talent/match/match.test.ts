import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Requirement, YearsTarget } from '../requirements.js';
import type { FactSource, SourcedTag } from '../types.js';
import { checkEligibility, freeHours } from './eligibility.js';
import type { ExpertFacts, MatchResultFact, ProjectFacts, ProjectStint } from './facts.js';
import { toReasons } from './reasons.js';
import { shownMaximum } from './numeric.js';
import { compareMatches, createScorer, newestResults, type Credit } from './score.js';

describe('shownMaximum', () => {
  it.each([
    [200 / 3, 33.3, 66.7],
    [100 / 3, 16.7, 33.3],
    [40, 24, 40],
    // The points were rounded up, so the maximum must not be below them.
    [100 / 3, 33.4, 33.4],
  ])('shows %d as a tidy number, at least the %d points earned', (maximum, points, shown) => {
    expect(shownMaximum(maximum, points)).toBe(shown);
  });
});

const day = '2026-10-01T12:00:00Z';
const later = '2026-10-02T12:00:00Z';
const source: FactSource = {
  origin: 'cv',
  parseId: '00000000-0000-4000-8000-000000000001',
  checkedAt: day,
  strength: 'claimed',
  confidence: 1,
  evidence: [{ start: 0, end: 14, quote: 'PRIVATE QUOTE!', context: 'experience' }],
};
const entered: FactSource = {
  origin: 'expert',
  parseId: null,
  checkedAt: null,
  confidence: null,
  strength: 'claimed',
  evidence: [],
};
const unknown: FactSource = { ...entered, origin: 'unknown' };
const claimed: FactSource = { ...source, checkedAt: null };
const tag = (value: string, patch: Partial<FactSource> = {}): SourcedTag => ({
  value,
  source: { ...source, ...patch },
});
const requirement = (
  kind: 'skill' | 'domain',
  tag: string,
  importance: 'required' | 'preferred' = 'required',
): Requirement => ({ kind, tag, importance, id: `${kind}:${tag}` });
const years: YearsTarget = { kind: 'min_years', id: 'years', value: 8 };
const hours: Requirement = { kind: 'min_weekly_hours', id: 'hours', value: 12 };
const project = (patch: Partial<ProjectFacts> = {}): ProjectFacts => ({
  projectId: 'project',
  requirements: [],
  assessmentIds: [],
  ...patch,
});
const expert = (patch: Partial<ExpertFacts> = {}): ExpertFacts => ({
  expertId: 'expert',
  accountActive: true,
  poolActive: true,
  assignedHere: false,
  onboarded: true,
  weeklyHours: 20,
  assignedHours: [],
  skills: [],
  domains: [],
  years: null,
  results: [],
  stints: [],
  ...patch,
});
const result = (patch: Partial<MatchResultFact> = {}): MatchResultFact => ({
  resultId: 'a',
  assessmentId: 'a',
  kind: 'assessment',
  status: 'passed',
  score: 70,
  decidedAt: day,
  ...patch,
});
const stint = (patch: Partial<ProjectStint> = {}): ProjectStint => ({
  assignmentId: 'a',
  projectId: 'past',
  at: day,
  outcome: 'completed',
  skills: [],
  domains: ['finance'],
  ...patch,
});
const credit: Credit = (required, held, kind) => {
  if (required === held) return 1;
  if (kind === 'skill' && required === 'valuation') {
    if (held === 'm&a') return 0.5;
    if (['equity valuation', 'business valuation'].includes(held)) return 1;
  }
  if (kind === 'skill' && required === 'financial modelling' && held === 'financial modeling')
    return 1;
  if (kind === 'skill' && required === 'financial modeling' && held === 'financial modelling')
    return 1;
  if (kind === 'domain' && required === 'finance' && held === 'banking') return 1;
  if (kind === 'domain' && required === 'finance' && held === 'insurance') return 0.5;
  return 0;
};
const scorer = createScorer(credit);
const workedProject = project({
  requirements: [
    requirement('skill', 'financial modelling'),
    requirement('skill', 'valuation'),
    requirement('skill', 'excel', 'preferred'),
    requirement('domain', 'finance'),
    years,
  ],
  assessmentIds: ['a', 'b'],
});
const workedExpert = expert({
  skills: [tag('financial modelling', { checkedAt: day }), tag('m&a', entered)],
  domains: [tag('finance')],
  years: { value: 6, source },
  results: [
    result(),
    result({ resultId: 'b', kind: 'project_test', decidedAt: later, score: 84 }),
    result({ resultId: 'c', assessmentId: 'b', score: null }),
  ],
  stints: [stint()],
});
const tenths = (points: number) => Math.round(points * 10);
const sum = (points: number[]) => points.reduce((total, points) => total + tenths(points), 0);

describe('eligibility', () => {
  it('passes positive hours at the minimum, ignoring onboarding, skills and domains', () => {
    expect(
      checkEligibility(
        project({ requirements: [...workedProject.requirements, hours] }),
        expert({ onboarded: false, assignedHours: [5, 3] }),
      ),
    ).toEqual({
      freeHours: 12,
      group: 'ranked',
      checks: ['account', 'pool', 'already_assigned', 'hours'].map((key) => ({
        key,
        state: 'pass',
        detail: 'ok',
      })),
    });
  });

  it.each([
    [{ accountActive: false }, [], 'account', 'fail', 'account_inactive', 'excluded'],
    [{ poolActive: false }, [], 'pool', 'fail', 'pool_inactive', 'excluded'],
    [{ assignedHere: true }, [], 'already_assigned', 'fail', 'already_assigned', 'excluded'],
    [{ assignedHours: [21] }, [], 'hours', 'fail', 'no_free_hours', 'excluded'],
    [{ assignedHours: [20] }, [hours], 'hours', 'fail', 'no_free_hours', 'excluded'],
    [{ assignedHours: [9] }, [hours], 'hours', 'fail', 'below_min_hours', 'excluded'],
    [{ weeklyHours: null }, [hours], 'hours', 'unknown', 'hours_unknown', 'needs_checking'],
    [{ assignedHours: [1, null] }, [hours], 'hours', 'unknown', 'hours_unknown', 'needs_checking'],
    [{ weeklyHours: null }, [], 'hours', 'pass', 'hours_unknown', 'ranked'],
    [{ assignedHours: [null] }, [], 'hours', 'pass', 'hours_unknown', 'ranked'],
  ] as const)(
    'reports filter outcomes for %j with %j',
    (facts, rules, key, state, detail, group) => {
      const outcome = checkEligibility(project({ requirements: [...rules] }), expert(facts));
      expect(outcome.group).toBe(group);
      expect(outcome.checks).toContainEqual({ key, state, detail });
    },
  );

  it('lets a known failure outweigh an unknown', () => {
    const e = expert({ accountActive: false, weeklyHours: null });
    const outcome = checkEligibility(project({ requirements: [hours] }), e);
    expect(outcome.group).toBe('excluded');
    expect(outcome.checks).toContainEqual({
      key: 'hours',
      state: 'unknown',
      detail: 'hours_unknown',
    });
    expect(freeHours(expert({ assignedHours: [15, 6] }))).toBe(-1);
    expect(freeHours(expert({ weeklyHours: null }))).toBeNull();
  });

  it.each([0, 5, 20, 40, null])('bounds unknown free hours with %s weekly hours', (weeklyHours) => {
    const limit = weeklyHours === null ? null : weeklyHours - 5;
    const minimums = limit !== null && limit > 1 ? [limit - 1, limit, limit + 1] : [1];
    for (const assignedHours of [
      [5, null],
      [null, 5],
    ]) {
      for (const minimum of [undefined, ...minimums]) {
        const outcome = checkEligibility(
          project({ requirements: minimum === undefined ? [] : [{ ...hours, value: minimum }] }),
          expert({ weeklyHours, assignedHours }),
        );
        const detail =
          limit !== null && limit <= 0
            ? 'no_free_hours'
            : limit !== null && minimum !== undefined && limit < minimum
              ? 'below_min_hours'
              : 'hours_unknown';
        expect(outcome.freeHours).toBeNull();
        expect(outcome.checks.at(-1)?.detail).toBe(detail);
        expect(outcome.group).toBe(
          detail !== 'hours_unknown'
            ? 'excluded'
            : minimum === undefined
              ? 'ranked'
              : 'needs_checking',
        );
      }
    }
  });
});

describe('score', () => {
  it('apportions the worked example and the same project without a years target', () => {
    const match = scorer.score(workedProject, workedExpert);
    expect(match.score).toBe(72.4);
    expect(match.parts.map((part) => part.points)).toEqual([24, 20, 7.5, 13.4, 7.5]);
    expect(match.order.skills).toBe(0.6);
    const scaled = scorer.score(
      {
        ...workedProject,
        requirements: workedProject.requirements.filter((rule) => rule !== years),
      },
      workedExpert,
    );
    expect(scaled.score).toBe(72.1);
    expect(scaled.parts.filter((part) => part.applies).map((part) => part.points)).toEqual([
      26.7, 22.2, 14.9, 8.3,
    ]);
    expect(scaled.parts.find((part) => part.key === 'experience')).toMatchObject({
      applies: false,
      points: 0,
      maxPoints: 0,
    });
  });

  it('shows missing facts as zero-point gaps and distinct neutral priors', () => {
    const match = scorer.score(workedProject, expert());
    expect(match.score).toBe(15);
    expect(match.parts.map((part) => part.points)).toEqual([0, 0, 0, 10, 5]);
    expect(match.gaps).toHaveLength(7);
    expect(match.gaps.every((gap) => gap.points === 0)).toBe(true);
    expect(match.contributions.map(({ kind, points }) => [kind, points])).toEqual([
      ['neutral_scores', 10],
      ['neutral_projects', 5],
    ]);
    const neutral = scorer.score(project(), workedExpert);
    expect(neutral.score).toBe(50);
    expect(toReasons(neutral).some(({ detail }) => detail.includes('No assessments'))).toBe(true);
  });

  it('uses 3.75 raw points for three of eight years and caps the value at one', () => {
    const three = scorer.score(workedProject, expert({ years: { value: 3, source } }));
    expect(three.order.total).toBe(18.75);
    expect(three.parts[2]).toMatchObject({ value: 0.375, points: 3.8 });
    expect(
      scorer.score(workedProject, expert({ years: { value: 80, source } })).parts[2],
    ).toMatchObject({ value: 1, points: 10 });
  });

  it('rounds 72.35 up and splits equal remainders by part order, then stable key', () => {
    const match = scorer.score(workedProject, {
      ...workedExpert,
      results: [result({ score: 83.5 })],
    });
    expect(match.order.total).toBe(72.35);
    expect(match.score).toBe(72.4);
    const equal = scorer.score(
      project({
        requirements: ['d', 'c', 'b', 'a', 'e', 'f'].map((value) => requirement('skill', value)),
      }),
      expert({ skills: ['d', 'c', 'b', 'a', 'e', 'f'].map((value) => tag(value)) }),
    );
    expect(equal.parts[0]?.points).toBe(57.2);
    expect(
      equal.contributions.filter(({ part }) => part === 'skills').map(({ points }) => points),
    ).toEqual([9.6, 9.6, 9.5, 9.5, 9.5, 9.5]);
  });

  it('selects exact, then narrower, then related, breaking ties by checked status and tag', () => {
    const p = project({ requirements: [requirement('skill', 'valuation')] });
    const related = tag('m&a', { checkedAt: day });
    const narrow = tag('equity valuation', entered);
    const firstTag = tag('business valuation', entered);
    const checkedNarrow = tag('equity valuation', { checkedAt: day });
    const exact = tag('valuation', entered);
    for (const [skills, held, kind] of [
      [[related], 'm&a', 'skill_related'],
      [[related, narrow], 'equity valuation', 'skill_narrower'],
      [[narrow, firstTag], 'business valuation', 'skill_narrower'],
      [[firstTag, checkedNarrow], 'equity valuation', 'skill_narrower'],
      [[checkedNarrow, exact], 'valuation', 'skill_exact'],
    ] as const) {
      expect(scorer.score(p, expert({ skills: [...skills] })).contributions[0]).toMatchObject({
        kind,
        detail: { held },
      });
    }
  });

  it('shows a listed-only fact as a gap only when it could have earned more', () => {
    const scoreFor = (skills: SourcedTag[]) =>
      scorer.score(
        project({ requirements: [requirement('skill', 'valuation')] }),
        expert({ skills }),
      );
    const gapsFor = (skills: SourcedTag[]) =>
      scoreFor(skills)
        .gaps.filter(({ kind }) => kind === 'gap_skill')
        .map(({ detail }) => ('held' in detail ? detail.held : undefined));
    const listed = claimed;

    expect(gapsFor([tag('valuation'), tag('m&a', listed)])).toEqual([]);
    expect(gapsFor([tag('valuation'), tag('business valuation', listed)])).toEqual([]);
    const partial = [tag('m&a'), tag('valuation', listed)];
    expect(gapsFor(partial)).toEqual(['valuation']);
    expect(scoreFor(partial).parts[0]?.value).toBe(0.5);
    expect(gapsFor([tag('valuation', listed)])).toEqual(['valuation']);
    expect(gapsFor([])).toEqual([null]);
  });

  it('treats equivalent aliases as the same term', () => {
    const p = project({ requirements: [requirement('skill', 'financial modelling')] });
    const match = scorer.score(p, expert({ skills: [tag('financial modeling')] }));
    expect(match.contributions[0]).toMatchObject({ kind: 'skill_exact' });
    expect(toReasons(match)[0]).toMatchObject({
      label: 'Financial modelling',
      detail: 'Financial modeling. Confirmed by the expert, not checked by Aptura',
    });
  });

  it.each([
    ['CV claimed', claimed, 15, null],
    ['legacy CV attributed', { ...claimed, strength: 'attributed' }, 15, null],
    ['CV confirmed', source, 85, 'Confirmed by the expert, not checked by Aptura'],
    [
      'legacy CV confirmed',
      { ...source, strength: 'attributed' },
      85,
      'Confirmed by the expert, not checked by Aptura',
    ],
    ['entered', entered, 85, 'Added by the expert, not checked by Aptura'],
    ['unknown', unknown, 15, null],
    ['unknown with a check', { ...unknown, checkedAt: day }, 15, null],
    ['removed CV', { ...claimed, removedAt: later }, 15, null],
    ['removed entered', { ...entered, removedAt: later }, 15, null],
    ['missing', null, 15, null],
  ] satisfies [string, FactSource | null, number, string | null][])(
    'scores skills, domains and years from %s and explains their points',
    (_name, factSource, score, wording) => {
      const p = project({
        requirements: [requirement('skill', 'valuation'), requirement('domain', 'finance'), years],
      });
      const match = scorer.score(
        p,
        expert(
          factSource === null
            ? {}
            : {
                skills: [tag('equity valuation', factSource)],
                domains: [tag('banking', factSource)],
                years: { value: 63, source: factSource },
              },
        ),
      );
      const reasons = toReasons(match);
      expect(match.score).toBe(score);
      expect(reasons).toContainEqual({
        label: 'Valuation',
        detail:
          wording === null ? 'No matching skill' : `Equity valuation is more specific. ${wording}`,
        weight: score === 85 ? 40 : 0,
      });
      expect(reasons).toContainEqual({
        label: 'Finance',
        detail: wording === null ? 'No matching field' : `Banking is more specific. ${wording}`,
        weight: score === 85 ? 20 : 0,
      });
      expect(reasons).toContainEqual({
        label: 'Experience',
        detail:
          score === 85
            ? `63 years against the 8-year target. ${wording}`
            : 'Years of experience aren’t confirmed for the 8-year target',
        weight: score === 85 ? 10 : 0,
      });
      expect(JSON.stringify(reasons)).not.toMatch(/no (skill|experience)|PRIVATE QUOTE|00000000/i);
      expect(sum(reasons.map(({ weight }) => weight))).toBe(tenths(match.score));
    },
  );

  it.each([
    [source, 'Confirmed by the expert, not checked by Aptura'],
    [entered, 'Added by the expert, not checked by Aptura'],
  ] as const)(
    'names the matching skill or field and its relationship for %j',
    (factSource, wording) => {
      const p = project({
        requirements: [requirement('skill', 'valuation'), requirement('domain', 'finance')],
      });
      for (const [skill, domain, skillMatch, domainMatch] of [
        ['valuation', 'finance', 'Exact match', 'Exact match'],
        [
          'equity valuation',
          'banking',
          'Equity valuation is more specific',
          'Banking is more specific',
        ],
        ['m&a', 'insurance', 'M&A is related', 'Insurance is related'],
      ] as const) {
        const match = scorer.score(
          p,
          expert({ skills: [tag(skill, factSource)], domains: [tag(domain, factSource)] }),
        );
        const reasons = toReasons(match);
        expect(reasons[0]).toMatchObject({
          label: 'Valuation',
          detail: `${skillMatch}. ${wording}`,
        });
        expect(reasons[1]).toMatchObject({
          label: 'Finance',
          detail: `${domainMatch}. ${wording}`,
        });
        expect(sum(reasons.map(({ weight }) => weight))).toBe(tenths(match.score));
      }
    },
  );

  it('preserves points, eligibility, group sizes and hash tie order when many CV claims are added', () => {
    const p = project({ requirements: [...workedProject.requirements, hours] });
    const people = [
      workedExpert,
      expert({ expertId: 'tie-a' }),
      expert({ expertId: 'tie-b' }),
      expert({ expertId: 'unknown-hours', weeklyHours: null }),
      expert({ expertId: 'inactive', accountActive: false }),
    ];
    const rank = (candidates: ExpertFacts[]) =>
      candidates
        .map((candidate) => ({
          match: scorer.score(p, candidate),
          eligibility: checkEligibility(p, candidate),
        }))
        .sort((a, b) => compareMatches(a.match, b.match))
        .map(({ match, eligibility }) => ({
          expertId: match.expertId,
          score: match.score,
          parts: match.parts,
          order: match.order,
          eligibility,
        }));
    const withClaims = people.map((person, index): ExpertFacts => ({
      ...person,
      skills: [
        ...person.skills,
        tag('valuation', claimed),
        tag('excel', claimed),
        ...Array.from({ length: index * 20 }, (_, i) => tag(`extra skill ${i}`, claimed)),
      ],
      domains: [...person.domains, tag('finance', { ...claimed, strength: 'attributed' })],
      years: person.years ?? { value: 8, source: claimed },
    }));
    const before = rank(people);
    expect(before.filter(({ eligibility }) => eligibility.group === 'ranked')).toHaveLength(3);
    expect(before.filter(({ eligibility }) => eligibility.group === 'needs_checking')).toHaveLength(
      1,
    );
    expect(before.filter(({ eligibility }) => eligibility.group === 'excluded')).toHaveLength(1);
    expect(rank(withClaims)).toEqual(before);
  });

  it('uses newest relevant results including failures and keeps a null result unknown', () => {
    const older = result({ resultId: 'z' });
    const latest = result({ resultId: '0', decidedAt: later, score: 54, status: 'failed' });
    const keyed = result({ resultId: '1', decidedAt: later, kind: 'project_test', score: 80 });
    const noScore = result({ resultId: '2', decidedAt: later, kind: 'project_test', score: null });
    const unrelated = result({ assessmentId: 'b', score: 100 });
    const results = [keyed, latest, unrelated, older, noScore, noScore];
    expect(newestResults(results)).toEqual([noScore, unrelated]);
    expect(newestResults([latest, older])).toEqual([latest]);
    expect(newestResults([latest, keyed])).toEqual([keyed]);
    const p = project({ assessmentIds: ['a', 'a', 'c'] });
    const match = scorer.score(p, expert({ results }));
    expect(match.parts[3]?.value).toBe(0.5);
    expect(match.gaps.map(({ kind }) => kind)).toEqual(['gap_score_missing', 'gap_result_missing']);
    expect(toReasons(match).some(({ detail }) => detail === 'Score not recorded')).toBe(true);
    // With titles, each result says which assessment it is. The points don't change.
    const named = toReasons(match, { a: 'Alpha test', c: 'Charlie test' });
    expect(named).toContainEqual(
      expect.objectContaining({ label: 'Project test: Alpha test', detail: 'Score not recorded' }),
    );
    expect(named).toContainEqual(
      expect.objectContaining({ label: 'Past scores: Charlie test', detail: 'No result recorded' }),
    );
    expect(named.map(({ weight }) => weight)).toEqual(toReasons(match).map(({ weight }) => weight));
    const scored = scorer.score(p, expert({ results: [latest] }));
    expect(toReasons(scored, { a: 'Alpha test' })).toContainEqual(
      expect.objectContaining({
        label: 'Assessment: Alpha test',
        detail: '54 out of 100 (failed)',
      }),
    );
    // Without a title, the label stays as it was.
    expect(toReasons(scored, { c: 'Charlie test' })).toContainEqual(
      expect.objectContaining({ label: 'Assessment', detail: '54 out of 100 (failed)' }),
    );
    expect(scorer.score(p, expert({ results: [latest] })).parts[3]?.value).toBe(0.52);
    expect(
      scorer.score(
        p,
        expert({
          results: [result({ score: 0 }), result({ assessmentId: 'c', score: 100 })],
        }),
      ).parts[3]?.value,
    ).toBe(0.5);
  });

  it('orders equivalent ISO offsets by kind and preserves sub-millisecond chronology', () => {
    const first = result({ kind: 'project_test', decidedAt: '2026-10-01T11:00:00.000001Z' });
    const second = result({ decidedAt: '2026-10-01T12:00:00.000002+01:00' });
    const equal = result({ decidedAt: '2026-10-01T12:00:00.000001+01:00' });
    expect(newestResults([second, first])).toEqual([second]);
    expect(newestResults([equal, first])).toEqual([first]);
  });

  it('counts one related stint per project using time then ID and ignores excluded removals', () => {
    const p = project({ requirements: [requirement('domain', 'banking')] });
    const removals = ['availability', 'expert_request', 'integrity', 'other'].map((outcome) => ({
      ...stint({ at: later }),
      outcome,
    })) as ProjectStint[];
    const match = scorer.score(
      p,
      expert({
        stints: [
          stint({ assignmentId: 'z', outcome: 'completed' }),
          stint({ assignmentId: 'b', at: later, outcome: 'active' }),
          stint({ assignmentId: 'c', at: later, outcome: 'performance' }),
          ...removals,
          stint({ projectId: 'active', domains: ['banking'], outcome: 'active' }),
          stint({ projectId: 'project', domains: [], outcome: 'project_ended' }),
          stint({ projectId: 'project', domains: [], at: later, outcome: 'active' }),
          stint({ projectId: 'unrelated', domains: ['oncology'] }),
        ],
      }),
    );
    expect(match.parts[4]?.value).toBe((0.5 + 0 + 0.75 + 1) / 4);
    expect(scorer.score(p, expert({ stints: removals })).parts[4]?.value).toBe(0.5);
    expect(
      scorer.score(
        project({ requirements: [requirement('skill', 'valuation')] }),
        expert({
          stints: [
            stint({ projectId: 'near', skills: ['business valuation'] }),
            stint({ projectId: 'related', skills: ['m&a'] }),
          ],
        }),
      ).parts[4]?.value,
    ).toBe(0.75);
  });

  it('renders calculation-specific reasons without copying evidence text or identifiers', () => {
    const match = scorer.score(workedProject, workedExpert);
    const reasons = toReasons(match);
    expect(reasons).toContainEqual({
      label: 'Financial modelling',
      detail: 'Exact match. Confirmed by the expert, not checked by Aptura',
      weight: 16,
    });
    expect(
      reasons.some(({ detail }) => detail.includes('Added by the expert, not checked by Aptura')),
    ).toBe(true);
    expect(reasons.some(({ detail }) => detail.includes('84'))).toBe(true);
    expect(JSON.stringify(reasons)).not.toMatch(/PRIVATE QUOTE|00000000|resultId|expertId/);
    expect(sum(reasons.map(({ weight }) => weight))).toBe(tenths(match.score));
  });

  it('ranks by the nine-decimal total, then skills, then past scores, then ascending hash', () => {
    const a = scorer.score(workedProject, workedExpert);
    const b = scorer.score(workedProject, { ...workedExpert, expertId: 'other' });
    expect(a.order.tie).toBe(createHash('sha256').update('project:expert').digest('hex'));
    for (const key of ['total', 'skills', 'pastScores'] as const) {
      expect(
        compareMatches({ ...a, order: { ...a.order, [key]: a.order[key] + 1e-8 } }, a),
      ).toBeLessThan(0);
    }
    expect(Math.sign(compareMatches(a, b))).toBe(a.order.tie < b.order.tie ? -1 : 1);
    expect(compareMatches(a, a)).toBe(0);
  });

  it.each([NaN, Infinity, -Infinity, -1, 169])('rejects corrupt hour inputs (%s)', (number) => {
    expect(() => freeHours(expert({ weeklyHours: number }))).toThrow(RangeError);
    expect(() => freeHours(expert({ weeklyHours: null, assignedHours: [null, number] }))).toThrow(
      RangeError,
    );
  });

  it.each([NaN, Infinity, -Infinity, -1, 101])(
    'rejects corrupt assessment scores (%s)',
    (score) => {
      expect(() => newestResults([result({ score })])).toThrow(RangeError);
      expect(() => scorer.score(workedProject, expert({ results: [result({ score })] }))).toThrow(
        RangeError,
      );
    },
  );

  it.each([NaN, Infinity, -Infinity, -1, 81])('rejects corrupt years (%s)', (value) => {
    const source: FactSource = { ...claimed, strength: 'attributed' };
    expect(() => scorer.score(workedProject, expert({ years: { value, source } }))).toThrow(
      RangeError,
    );
  });

  it.each([NaN, Infinity, -Infinity, 0, 81])('rejects corrupt targets (%s)', (value) => {
    expect(() =>
      checkEligibility(project({ requirements: [{ ...hours, value }] }), expert()),
    ).toThrow(RangeError);
    expect(() => scorer.score(project({ requirements: [{ ...years, value }] }), expert())).toThrow(
      RangeError,
    );
  });

  it('rejects corrupt timestamps and returned credits', () => {
    expect(() => newestResults([result({ decidedAt: 'yesterday' })])).toThrow(RangeError);
    expect(() =>
      scorer.score(workedProject, expert({ stints: [stint({ at: 'yesterday' })] })),
    ).toThrow(RangeError);
    const corruptCredit = (() => NaN) as Credit;
    expect(() => createScorer(corruptCredit).score(workedProject, workedExpert)).toThrow(
      RangeError,
    );
  });

  it('preserves sums, monotonicity and determinism across 500 seeded cases', () => {
    let seed = 321;
    function integer(max: number) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * max);
    }
    const pick = <T>(items: T[]) => items.filter(() => integer(2) === 1);
    for (let i = 0; i < 500; i++) {
      const p = project({
        requirements: pick(workedProject.requirements),
        assessmentIds: pick(['a', 'b', 'c']),
      });
      const e = expert({
        skills: pick([...workedExpert.skills, tag('excel', claimed), tag('valuation')]),
        domains: pick([...workedExpert.domains, tag('banking')]),
        years: integer(2) ? { value: integer(81), source } : null,
        results: pick([
          ...workedExpert.results,
          result({
            resultId: 'd',
            assessmentId: 'b',
            decidedAt: later,
            score: integer(10001) / 100,
          }),
          result({ resultId: 'e', assessmentId: 'c', score: integer(10001) / 100 }),
        ]),
        stints: pick([
          stint(),
          stint({ at: later, outcome: 'performance' }),
          stint({ projectId: 'active', outcome: 'active' }),
          stint({ projectId: 'current', outcome: 'project_ended' }),
        ]),
      });
      const match = scorer.score(p, e);
      expect(match.score).toBeGreaterThanOrEqual(0);
      expect(match.score).toBeLessThanOrEqual(100);
      expect(sum(match.parts.map(({ points }) => points))).toBe(tenths(match.score));
      const entries = [...match.contributions, ...match.gaps];
      expect(new Set(entries.map(({ key }) => key)).size).toBe(entries.length);
      for (const part of match.parts) {
        expect(
          sum(entries.filter((entry) => entry.part === part.key).map(({ points }) => points)),
        ).toBe(tenths(part.points));
      }
      expect(sum(toReasons(match).map(({ weight }) => weight))).toBe(tenths(match.score));
      expect(
        scorer.score(
          {
            ...p,
            requirements: p.requirements.toReversed(),
            assessmentIds: p.assessmentIds.toReversed(),
          },
          {
            ...e,
            skills: e.skills.toReversed(),
            domains: e.domains.toReversed(),
            results: e.results.toReversed(),
            stints: e.stints.toReversed(),
          },
        ),
      ).toEqual(match);
      expect(
        scorer.score(p, { ...e, skills: [...e.skills, tag('excel')] }).score,
      ).toBeGreaterThanOrEqual(match.score);
      const renamed = scorer.score(p, { ...e, expertId: 'another' });
      expect(renamed.order.tie).not.toBe(match.order.tie);
      expect(renamed).toEqual({
        ...match,
        expertId: 'another',
        order: { ...match.order, tie: renamed.order.tie },
      });
    }
  });
});
