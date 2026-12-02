import { describe, expect, it } from 'vitest';
import {
  AUTO_MERGE_AT,
  bandFor,
  combineProfiles,
  matchProfiles,
  normalizeEmail,
  normalizeLinkedin,
  normalizeName,
  normalizeNpi,
  normalizeOrcid,
  normalizeOrg,
  normalizePhone,
  prospectDisplayId,
  REVIEW_AT,
  scoreParts,
  survivorship,
  trigramSimilarity,
  type MatchProfile,
} from './identity-match.js';

const empty: MatchProfile = {
  emails: [],
  linkedinSlugs: [],
  npis: [],
  orcids: [],
  phones: [],
  names: [],
  employers: [],
  titles: [],
  domains: [],
};

function profile(fields: Partial<MatchProfile>): MatchProfile {
  return { ...empty, ...fields };
}

/** A person with every soft signal filled, so tests change one thing at a time. */
function person(name: string, overrides: Partial<MatchProfile> = {}): MatchProfile {
  return profile({
    names: [normalizeName(name) ?? ''],
    employers: [normalizeOrg('Riverside Oncology Institute') ?? ''],
    titles: ['medical oncologist'],
    domains: ['oncology', 'clinical trials'],
    ...overrides,
  });
}

describe('normalization', () => {
  it('strips accents, honorifics and punctuation, and maps nicknames on the first name', () => {
    expect(normalizeName('Dr. José Álvarez, MD')).toBe('jose alvarez');
    expect(normalizeName('Bob Chen')).toBe('robert chen');
    expect(normalizeName('Robert  Chen')).toBe('robert chen');
    expect(normalizeName('Prof. María González-Ruiz PhD')).toBe('maria gonzalezruiz');
    expect(normalizeName('  ')).toBeNull();
    // Only the first token is a nickname.
    expect(normalizeName('Lena Bob')).toBe('lena bob');
  });

  it('reads exact keys from the shapes lists use', () => {
    expect(normalizeEmail('  Lena.Ortiz@Example.COM ')).toBe('lena.ortiz@example.com');
    expect(normalizeEmail('not an email')).toBeNull();
    expect(normalizeLinkedin('https://www.linkedin.com/in/Lena-Ortiz/')).toBe('lena-ortiz');
    expect(normalizeLinkedin('lena-ortiz')).toBe('lena-ortiz');
    expect(normalizeNpi('1234-567-890')).toBe('1234567890');
    expect(normalizeNpi('12345')).toBeNull();
    expect(normalizeOrcid('https://orcid.org/0000-0002-1825-009x')).toBe('0000-0002-1825-009X');
    expect(normalizePhone('(415) 555-0134')).toBe('+14155550134');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('555')).toBeNull();
    expect(normalizeOrg('The Riverside Oncology Institute, Inc.')).toBe(
      'riverside oncology institute',
    );
  });

  it('computes trigram similarity the way pg_trgm does', () => {
    expect(trigramSimilarity('lena ortiz', 'lena ortiz')).toBe(1);
    // pg_trgm: similarity('word', 'two words') = 0.36363637
    expect(trigramSimilarity('word', 'two words')).toBeCloseTo(0.3636, 3);
    expect(trigramSimilarity('abc', 'xyz')).toBe(0);
  });
});

describe('exact rules', () => {
  it.each([
    ['exact_email', { emails: ['a@example.com'] }],
    ['exact_linkedin', { linkedinSlugs: ['lena-ortiz'] }],
    ['exact_npi', { npis: ['1234567890'] }],
    ['exact_orcid', { orcids: ['0000-0002-1825-0097'] }],
    ['exact_phone', { phones: ['+14155550134'] }],
  ] as const)('%s merges two people whose names differ', (rule, key) => {
    const a = person('Lena Ortiz', key);
    const b = person('Elena Ortiz-Vega', { ...key, employers: ['somewhere else'] });
    expect(matchProfiles(a, b)).toEqual({ decision: 'merge', rule, score: 1 });
  });

  it('checks email before LinkedIn when both match', () => {
    const keys = { emails: ['a@example.com'], linkedinSlugs: ['a-b'] };
    expect(matchProfiles(profile(keys), profile(keys))).toMatchObject({ rule: 'exact_email' });
  });
});

describe('conflicts', () => {
  it('a different NPI blocks a merge, even with the same name, employer and email', () => {
    const a = person('Daniel Price', { npis: ['1111111111'], emails: ['d@example.com'] });
    const b = person('Daniel Price', { npis: ['2222222222'], emails: ['d@example.com'] });
    expect(matchProfiles(a, b)).toMatchObject({ decision: 'blocked', reason: 'npi_conflict' });
  });

  it('a different ORCID blocks a merge', () => {
    const a = person('Daniel Price', { orcids: ['0000-0001-0000-0001'] });
    const b = person('Daniel Price', { orcids: ['0000-0001-0000-0002'] });
    expect(matchProfiles(a, b)).toMatchObject({ decision: 'blocked', reason: 'orcid_conflict' });
  });

  it('an NPI on only one side is not a conflict', () => {
    const a = person('Daniel Price', { npis: ['1111111111'] });
    const b = person('Daniel Price');
    expect(matchProfiles(a, b)).toMatchObject({ decision: 'merge', rule: 'fuzzy_score' });
  });

  it('a merged cluster carries its NPI, so a later third record still conflicts', () => {
    const cluster = combineProfiles(
      person('Daniel Price', { npis: ['1111111111'] }),
      person('Dan Price'),
    );
    const other = person('Daniel Price', { npis: ['2222222222'] });
    expect(matchProfiles(cluster, other)).toMatchObject({ decision: 'blocked' });
  });
});

describe('fuzzy score', () => {
  it('merges nickname and accent variants with the same employer, title and fields', () => {
    expect(matchProfiles(person('Bob Chen'), person('Robert Chen'))).toMatchObject({
      decision: 'merge',
      rule: 'fuzzy_score',
    });
    expect(matchProfiles(person('José Álvarez'), person('Jose Alvarez'))).toMatchObject({
      decision: 'merge',
    });
  });

  it('weights name 0.45, employer 0.25, title 0.15, fields 0.15', () => {
    const parts = scoreParts(
      person('Lena Ortiz', { titles: ['oncologist'], domains: ['oncology'] }),
      person('Lena Ortiz'),
    );
    expect(parts.name).toBe(1);
    expect(parts.employer).toBe(1);
    expect(parts.domains).toBe(0.5);
    expect(parts.score).toBeCloseTo(0.45 + 0.25 + 0.15 * (parts.title ?? 0) + 0.15 * 0.5, 3);
  });

  it('sends a near miss to review: same workplace, a longer surname', () => {
    const decision = matchProfiles(person('Maria Gonzalez'), person('María González-Ruiz'));
    expect(decision.decision).toBe('review');
    expect(decision.score).toBeGreaterThanOrEqual(REVIEW_AT);
    expect(decision.score).toBeLessThan(AUTO_MERGE_AT);
  });

  it('keeps different people apart', () => {
    expect(
      matchProfiles(
        person('Lena Ortiz'),
        person('Tobias Wren', { employers: ['harbor legal'], titles: ['counsel'] }),
      ),
    ).toMatchObject({ decision: 'separate' });
  });

  it('never auto-merges on a name alone', () => {
    const a = profile({ names: ['lena ortiz'] });
    const decision = matchProfiles(a, a);
    expect(decision).toMatchObject({ decision: 'review', score: 1 });
    expect(scoreParts(a, a).enoughEvidence).toBe(false);
  });

  it('scales the weights up when a list did not collect a signal', () => {
    const a = profile({ names: ['lena ortiz'], employers: ['riverside'], titles: ['oncologist'] });
    expect(scoreParts(a, a).score).toBe(1);
    expect(matchProfiles(a, a)).toMatchObject({ decision: 'merge' });
  });
});

describe('threshold bands', () => {
  it.each([
    [1, 'merge'],
    [AUTO_MERGE_AT, 'merge'],
    [AUTO_MERGE_AT - 0.0001, 'review'],
    [REVIEW_AT, 'review'],
    [REVIEW_AT - 0.0001, 'separate'],
    [0, 'separate'],
  ] as const)('%d → %s', (score, decision) => {
    expect(bandFor(score)).toEqual({ decision });
  });

  it('caps a score without enough evidence at review', () => {
    expect(bandFor(0.99, false)).toEqual({ decision: 'review' });
  });
});

describe('survivorship', () => {
  const at = (day: number) => new Date(Date.UTC(2026, 10, day));
  const record = {
    fullName: null,
    email: null,
    title: null,
    employer: null,
    domains: [] as string[],
  };

  it('prefers a referral over a list, and the newest among equals', () => {
    const golden = survivorship([
      { ...record, rank: 1, createdAt: at(3), fullName: 'L. Ortiz', email: 'list@example.com' },
      { ...record, rank: 2, createdAt: at(1), fullName: 'Dr. Lena Ortiz' },
      {
        ...record,
        rank: 1,
        createdAt: at(5),
        email: 'newer@example.com',
        title: 'Oncologist',
        employer: 'Riverside',
        domains: ['oncology'],
      },
    ]);
    expect(golden).toEqual({
      displayName: 'Dr. Lena Ortiz',
      primaryEmail: 'newer@example.com',
      headline: 'Oncologist, Riverside',
      domains: ['oncology'],
    });
  });
});

it('shows a short, stable display ID', () => {
  expect(prospectDisplayId('019ad3c2-7a10-7c3e-9f00-1234567890ab')).toBe('prs_1234567890ab');
});
