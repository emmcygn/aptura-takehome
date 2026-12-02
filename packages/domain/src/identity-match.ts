/*
 * Identity resolution for sourced prospects. Pure functions only: the outreach
 * module loads the records, this file decides, and the module writes.
 *
 * 1. Exact keys first: normalized email, LinkedIn slug, NPI, ORCID, E.164 phone.
 * 2. Otherwise a weighted fuzzy score with two thresholds (Fellegi–Sunter style):
 *    auto-merge at AUTO_MERGE_AT or above, a review queue from REVIEW_AT, separate below.
 * 3. A conflicting NPI or ORCID always blocks a merge, exact keys included.
 */

export const AUTO_MERGE_AT = 0.92;
export const REVIEW_AT = 0.75;
/** pg_trgm's default `similarity` cut-off, used to pick candidate pairs. */
export const BLOCKING_SIMILARITY = 0.3;

export const SCORE_WEIGHTS = { name: 0.45, employer: 0.25, title: 0.15, domains: 0.15 } as const;

export const MATCH_RULES = [
  'exact_email',
  'exact_linkedin',
  'exact_npi',
  'exact_orcid',
  'exact_phone',
  'fuzzy_score',
] as const;
export type MatchRule = (typeof MATCH_RULES)[number];

/** Everything known about one person (or one cluster of records), already normalized. */
export interface MatchProfile {
  emails: readonly string[];
  linkedinSlugs: readonly string[];
  npis: readonly string[];
  orcids: readonly string[];
  phones: readonly string[];
  /** Output of `normalizeName`. */
  names: readonly string[];
  /** Output of `normalizeOrg`. */
  employers: readonly string[];
  titles: readonly string[];
  domains: readonly string[];
}

export type MatchDecision =
  | { decision: 'merge'; rule: MatchRule; score: number }
  | { decision: 'review'; rule: 'fuzzy_score'; score: number }
  | { decision: 'separate'; rule: 'fuzzy_score'; score: number }
  | { decision: 'blocked'; reason: 'npi_conflict' | 'orcid_conflict'; score: number };

export interface ScoreParts {
  name: number;
  employer: number | null;
  title: number | null;
  domains: number | null;
  score: number;
  /** Fuzzy auto-merge needs a name plus at least two other signals. */
  enoughEvidence: boolean;
}

// ---------------------------------------------------------------------------
// Normalization

const HONORIFICS = new Set([
  'dr',
  'prof',
  'professor',
  'mr',
  'mrs',
  'ms',
  'mx',
  'md',
  'phd',
  'mph',
  'mba',
  'rn',
  'do',
  'dds',
  'jr',
  'sr',
  'ii',
  'iii',
  'facp',
  'frcp',
]);

/** First-name nicknames mapped to one canonical form. Applied to the first token only. */
export const NICKNAMES: Readonly<Record<string, string>> = {
  bob: 'robert',
  bobby: 'robert',
  rob: 'robert',
  robbie: 'robert',
  bill: 'william',
  billy: 'william',
  will: 'william',
  liz: 'elizabeth',
  beth: 'elizabeth',
  betty: 'elizabeth',
  kate: 'katherine',
  katie: 'katherine',
  kathy: 'katherine',
  catherine: 'katherine',
  jim: 'james',
  jimmy: 'james',
  mike: 'michael',
  mick: 'michael',
  dan: 'daniel',
  danny: 'daniel',
  alex: 'alexander',
  sasha: 'alexander',
  chris: 'christopher',
  tom: 'thomas',
  tommy: 'thomas',
  joe: 'joseph',
  joey: 'joseph',
  dave: 'david',
  steve: 'stephen',
  steven: 'stephen',
  nick: 'nicholas',
  matt: 'matthew',
  andy: 'andrew',
  drew: 'andrew',
  tony: 'anthony',
  jen: 'jennifer',
  jenny: 'jennifer',
  meg: 'margaret',
  maggie: 'margaret',
  peggy: 'margaret',
  ed: 'edward',
  ted: 'edward',
  ben: 'benjamin',
  sam: 'samuel',
  sue: 'susan',
  susie: 'susan',
};

const ORG_NOISE = new Set(['the', 'inc', 'llc', 'ltd', 'plc', 'gmbh', 'co', 'corp', 'and', 'of']);

export function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/\p{M}+/gu, '');
}

function words(value: string): string[] {
  return stripAccents(value)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/** "Dr. Bob Chén, MD" → "robert chen". Hyphens join, so "Gonzalez-Ruiz" → "gonzalezruiz". */
export function normalizeName(value: string | null | undefined): string | null {
  if (!value) return null;
  const tokens = words(value.replace(/[-'’]/g, '')).filter((word) => !HONORIFICS.has(word));
  if (tokens.length === 0) return null;
  const [first, ...rest] = tokens;
  const canonical = NICKNAMES[first as string] ?? first;
  return [canonical, ...rest].join(' ');
}

export function normalizeOrg(value: string | null | undefined): string | null {
  if (!value) return null;
  const tokens = words(value).filter((word) => !ORG_NOISE.has(word));
  return tokens.length === 0 ? null : tokens.join(' ');
}

export function normalizeTitle(value: string | null | undefined): string | null {
  if (!value) return null;
  const tokens = words(value);
  return tokens.length === 0 ? null : tokens.join(' ');
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(value: string | null | undefined): string | null {
  if (!value) return null;
  const email = value.trim().toLowerCase();
  return EMAIL.test(email) && email.length <= 254 ? email : null;
}

/** `https://www.linkedin.com/in/Lena-Ortiz/` → `lena-ortiz`. A bare slug is accepted too. */
export function normalizeLinkedin(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  const match = /linkedin\.com\/in\/([a-z0-9-]{3,100})/.exec(trimmed);
  if (match?.[1]) return match[1];
  return /^[a-z0-9-]{3,100}$/.test(trimmed) ? trimmed : null;
}

/** NPI: exactly ten digits after removing spaces and dashes. */
export function normalizeNpi(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/[\s-]/g, '');
  return /^\d{10}$/.test(digits) ? digits : null;
}

/** ORCID: `0000-0002-1825-0097`, from a bare ID or an orcid.org URL. */
export function normalizeOrcid(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dX])/i.exec(value.trim());
  return match ? `${match[1]}-${match[2]}-${match[3]}-${match[4]?.toUpperCase()}` : null;
}

/** E.164. Ten bare digits are read as a North American number. */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+'))
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

// ---------------------------------------------------------------------------
// Similarity

/** The same trigrams as Postgres pg_trgm: each word padded with two spaces before, one after. */
export function trigrams(value: string): Set<string> {
  const result = new Set<string>();
  for (const word of value.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!word) continue;
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) result.add(padded.slice(i, i + 3));
  }
  return result;
}

/** pg_trgm `similarity`: shared trigrams over all distinct trigrams. */
export function trigramSimilarity(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

function best(left: readonly string[], right: readonly string[]): number | null {
  if (left.length === 0 || right.length === 0) return null;
  let top = 0;
  for (const a of left) for (const b of right) top = Math.max(top, trigramSimilarity(a, b));
  return top;
}

function jaccard(left: readonly string[], right: readonly string[]): number | null {
  if (left.length === 0 || right.length === 0) return null;
  const a = new Set(left);
  const b = new Set(right);
  let shared = 0;
  for (const value of a) if (b.has(value)) shared += 1;
  return shared / (a.size + b.size - shared);
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;

/**
 * Weighted score in 0–1. A signal missing on either side is left out and the
 * remaining weights are scaled up, so a sparse record isn't punished for what a
 * list didn't collect. `enoughEvidence` stops a name-only match auto-merging.
 */
export function scoreParts(a: MatchProfile, b: MatchProfile): ScoreParts {
  const name = best(a.names, b.names) ?? 0;
  const employer = best(a.employers, b.employers);
  const title = best(a.titles, b.titles);
  const domains = jaccard(a.domains, b.domains);
  let weighted = SCORE_WEIGHTS.name * name;
  let weights: number = SCORE_WEIGHTS.name;
  let others = 0;
  for (const [key, value] of [
    ['employer', employer],
    ['title', title],
    ['domains', domains],
  ] as const) {
    if (value === null) continue;
    weighted += SCORE_WEIGHTS[key] * value;
    weights += SCORE_WEIGHTS[key];
    others += 1;
  }
  return {
    name: round(name),
    employer: employer === null ? null : round(employer),
    title: title === null ? null : round(title),
    domains: domains === null ? null : round(domains),
    score: round(weighted / weights),
    enoughEvidence: others >= 2,
  };
}

function shares(left: readonly string[], right: readonly string[]): boolean {
  const set = new Set(left);
  return right.some((value) => set.has(value));
}

function conflicts(left: readonly string[], right: readonly string[]): boolean {
  return left.length > 0 && right.length > 0 && !shares(left, right);
}

/** The whole decision for one pair of people. */
export function matchProfiles(a: MatchProfile, b: MatchProfile): MatchDecision {
  const parts = scoreParts(a, b);
  if (conflicts(a.npis, b.npis)) {
    return { decision: 'blocked', reason: 'npi_conflict', score: parts.score };
  }
  if (conflicts(a.orcids, b.orcids)) {
    return { decision: 'blocked', reason: 'orcid_conflict', score: parts.score };
  }
  if (shares(a.emails, b.emails)) return { decision: 'merge', rule: 'exact_email', score: 1 };
  if (shares(a.linkedinSlugs, b.linkedinSlugs)) {
    return { decision: 'merge', rule: 'exact_linkedin', score: 1 };
  }
  if (shares(a.npis, b.npis)) return { decision: 'merge', rule: 'exact_npi', score: 1 };
  if (shares(a.orcids, b.orcids)) return { decision: 'merge', rule: 'exact_orcid', score: 1 };
  if (shares(a.phones, b.phones)) return { decision: 'merge', rule: 'exact_phone', score: 1 };
  return { ...bandFor(parts.score, parts.enoughEvidence), rule: 'fuzzy_score', score: parts.score };
}

/** Threshold bands. Without enough evidence the best a fuzzy score can reach is review. */
export function bandFor(
  score: number,
  enoughEvidence = true,
): { decision: 'merge' | 'review' | 'separate' } {
  if (score >= AUTO_MERGE_AT && enoughEvidence) return { decision: 'merge' };
  if (score >= REVIEW_AT) return { decision: 'review' };
  return { decision: 'separate' };
}

/** Joins two profiles, as when two clusters merge. */
export function combineProfiles(a: MatchProfile, b: MatchProfile): MatchProfile {
  const join = (left: readonly string[], right: readonly string[]) => [
    ...new Set([...left, ...right]),
  ];
  return {
    emails: join(a.emails, b.emails),
    linkedinSlugs: join(a.linkedinSlugs, b.linkedinSlugs),
    npis: join(a.npis, b.npis),
    orcids: join(a.orcids, b.orcids),
    phones: join(a.phones, b.phones),
    names: join(a.names, b.names),
    employers: join(a.employers, b.employers),
    titles: join(a.titles, b.titles),
    domains: join(a.domains, b.domains),
  };
}

// ---------------------------------------------------------------------------
// Survivorship

export const SOURCE_KINDS = [
  'conference_list',
  'publication',
  'referral',
  'csv_upload',
  'agent_run',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Verified source > referral > list or scrape. */
export const SOURCE_RANK: Readonly<Record<SourceKind, number>> = {
  referral: 2,
  csv_upload: 1,
  conference_list: 1,
  publication: 1,
  agent_run: 1,
};
export const VERIFIED_RANK = 3;

export interface SurvivorRecord {
  rank: number;
  createdAt: Date;
  fullName: string | null;
  email: string | null;
  title: string | null;
  employer: string | null;
  domains: readonly string[];
}

export interface GoldenFields {
  displayName: string;
  primaryEmail: string | null;
  headline: string | null;
  domains: string[];
}

/** Best source first, newest first among equals. Each field takes the first record that has it. */
export function survivorship(records: readonly SurvivorRecord[]): GoldenFields {
  const ordered = [...records].sort(
    (a, b) => b.rank - a.rank || b.createdAt.getTime() - a.createdAt.getTime(),
  );
  const first = <T>(pick: (record: SurvivorRecord) => T | null): T | null => {
    for (const record of ordered) {
      const value = pick(record);
      if (value !== null && value !== '') return value;
    }
    return null;
  };
  const title = first((record) => record.title);
  const employer = first((record) => record.employer);
  const headline = title && employer ? `${title}, ${employer}` : (title ?? employer);
  const domains = [...new Set(ordered.flatMap((record) => record.domains))].sort();
  return {
    displayName: first((record) => record.fullName?.trim() || null) ?? 'Unnamed prospect',
    primaryEmail: first((record) => record.email),
    headline,
    domains,
  };
}

/** `prs_` plus the random tail of the UUID. The full UUID is the real key. */
export function prospectDisplayId(id: string): string {
  return `prs_${id.replace(/-/g, '').slice(-12)}`;
}
