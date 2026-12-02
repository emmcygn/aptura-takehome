import {
  assessments,
  expertProfiles,
  POOL_STATUSES,
  profileFields,
  QUALITY_TIERS,
  readExpertQualityTiers,
  projectAssignments,
  projects,
  rankedAssessmentResultsSql,
  readAssessmentResultCandidate,
  users,
  type PoolStatus,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, exists, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { pastPerformanceReason, TIER_LABELS } from '@aptura/domain';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { displayTerm } from '../../talent/display.js';
import { sharedTags, type ClaimField, type SharedTag } from '../../talent/shared.js';
import { canonicalTag, credit, isKnownTerm } from '../../talent/taxonomy/index.js';
import { tagSchema } from '../../talent/types.js';
import { unknownTerm } from './errors.js';

/** People read at a time. The shared results query accepts at most 500 IDs. */
export const SEARCH_BATCH = 500;
const MAX_FILTERS = 20;

const distinct = (values: readonly string[]) =>
  new Set(values.map((value) => value.toLowerCase())).size === values.length;
const match = z.enum(['any', 'all']);
const term = tagSchema.or(
  // The error never repeats what was typed.
  z.string().transform((): never => {
    throw unknownTerm();
  }),
);
const termFilter = z.strictObject({
  terms: z.array(term).max(MAX_FILTERS).refine(distinct),
  match,
});

/** One search, and where to continue it from. The cursor isn't a filter. */
export const searchRequestSchema = z
  .strictObject({
    skills: termFilter,
    domains: termFilter,
    /** A current pass with at least this score, in one assessment or (null) any of them. */
    score: z
      .strictObject({ assessmentId: z.uuid().nullable(), minimum: z.number().min(0).max(100) })
      .nullable(),
    projects: z.strictObject({
      ids: z.array(z.uuid()).max(MAX_FILTERS).refine(distinct),
      match,
    }),
    includeBlocked: z.boolean(),
    /** Only people whose quality tier in force is one of these. Left out or empty: no filter. */
    tiers: z.array(z.enum(QUALITY_TIERS)).max(QUALITY_TIERS.length).refine(distinct).optional(),
    limit: z.int().min(1).max(50),
    cursor: z.string().min(1).max(1024).optional(),
  })
  .refine(
    ({ skills, domains, projects }) =>
      skills.terms.length + domains.terms.length + projects.ids.length <= MAX_FILTERS,
  );
export type SearchInput = Omit<z.infer<typeof searchRequestSchema>, 'cursor'>;

export interface SearchReason {
  filter: 'skill' | 'field' | 'score' | 'project' | 'quality';
  label: string;
  detail: string;
}

export interface SearchRow {
  expertId: string;
  name: string;
  poolStatus: PoolStatus;
  /** Only what matched a filter. */
  reasons: SearchReason[];
}

export interface SearchPage {
  /** Newest account first. */
  rows: SearchRow[];
  /** Null once everyone has been searched. */
  nextCursor: string | null;
  /** This request stopped before the page was full or everyone was searched. */
  partial: boolean;
}

/** Only exact terms from the reviewed list can be searched for. */
export function checkTerms({ skills, domains }: SearchInput): void {
  for (const [kind, terms] of [
    ['skill', skills.terms],
    ['domain', domains.terms],
  ] as const) {
    for (const name of terms) {
      if (!isKnownTerm(name, kind) || canonicalTag(name, kind) !== name) throw unknownTerm();
    }
  }
}

type Person = {
  expertId: string;
  name: string;
  poolStatus: PoolStatus;
  skills: string[];
  domains: string[];
};

/** Up to 500 people in the pool, newest first, who come after `after`. */
export function loadPeople(
  tx: Tx,
  { includeBlocked }: SearchInput,
  after: string | null,
  limit = SEARCH_BATCH,
): Promise<Person[]> {
  return tx
    .select({
      expertId: expertProfiles.userId,
      name: users.fullName,
      poolStatus: expertProfiles.poolStatus,
      skills: expertProfiles.skills,
      domains: expertProfiles.domains,
    })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(
      and(
        eq(users.status, 'active'),
        isNull(users.anonymizedAt),
        inArray(
          expertProfiles.poolStatus,
          POOL_STATUSES.filter((status) => includeBlocked || status !== 'blocked'),
        ),
        after === null ? undefined : lt(expertProfiles.userId, after),
      ),
    )
    .orderBy(desc(expertProfiles.userId))
    .limit(limit);
}

/** What each person matched, or null if they didn't match this kind of filter. */
type Matches = Map<string, SearchReason[]>;

/** Adds the reasons, and keeps only the people who matched. */
function keepMatches(rows: SearchRow[], matches: Matches): SearchRow[] {
  return rows.flatMap((row) => {
    const reasons = matches.get(row.expertId);
    return reasons === undefined ? [] : [{ ...row, reasons: [...row.reasons, ...reasons] }];
  });
}

const enough = (found: number, wanted: number, how: 'any' | 'all') =>
  how === 'all' ? found === wanted : found > 0;

function matchTerms(
  shared: readonly SharedTag[],
  { terms, match: how }: SearchInput['skills'],
  kind: 'skill' | 'domain',
): SearchReason[] | null {
  const reasons = terms.flatMap((wanted): SearchReason[] => {
    // Full credit means it's the same term, or a more specific one.
    const held =
      shared.find(({ value }) => value === wanted) ??
      shared
        .filter(({ value }) => credit(wanted, value, kind) === 1)
        .sort((a, b) => (a.value < b.value ? -1 : 1))[0];
    if (held === undefined) return [];
    const note = 'Added by the expert, not checked by Aptura';
    // Shown in the same case as ranking. The terms searched for stay as they were sent.
    return [
      {
        filter: kind === 'skill' ? 'skill' : 'field',
        label: displayTerm(wanted),
        detail:
          held.value === wanted ? note : `${displayTerm(held.value)} is more specific. ${note}`,
      },
    ];
  });
  return enough(reasons.length, terms.length, how) ? reasons : null;
}

async function matchAllTerms(
  tx: Tx,
  input: SearchInput,
  field: ClaimField,
  rows: readonly SearchRow[],
  people: ReadonlyMap<string, Person>,
): Promise<Matches> {
  const saved = await tx
    .select({ expertId: profileFields.expertId, value: profileFields.value })
    .from(profileFields)
    .where(
      and(
        eq(profileFields.field, field),
        inArray(
          profileFields.expertId,
          rows.map(({ expertId }) => expertId),
        ),
      ),
    );
  const values = new Map(saved.map(({ expertId, value }) => [expertId, value]));
  const matches: Matches = new Map();
  for (const { expertId } of rows) {
    const shared = sharedTags(field, values.get(expertId), people.get(expertId)?.[field] ?? []);
    const reasons = matchTerms(shared, input[field], field === 'skills' ? 'skill' : 'domain');
    if (reasons !== null) matches.set(expertId, reasons);
  }
  return matches;
}

const OUTCOMES = {
  completed: 'Completed',
  project_ended: 'The project ended',
  active: 'Working on it now',
  performance: 'Assignment ended for performance',
} as const;

/** As in ranking: other reasons for leaving may be private, so they're never read. */
const isSharedOutcome = or(
  inArray(projectAssignments.status, ['active', 'completed']),
  inArray(projectAssignments.removalReason, ['project_ended', 'performance']),
);

async function matchProjects(
  tx: Tx,
  { projects: { ids, match: how } }: SearchInput,
  rows: readonly SearchRow[],
): Promise<Matches> {
  const work = await tx
    .select({
      expertId: projectAssignments.expertId,
      projectId: projectAssignments.projectId,
      name: projects.name,
      status: projectAssignments.status,
      reason: projectAssignments.removalReason,
    })
    .from(projectAssignments)
    .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
    .where(
      and(
        inArray(
          projectAssignments.expertId,
          rows.map(({ expertId }) => expertId),
        ),
        inArray(projectAssignments.projectId, ids),
        isSharedOutcome,
      ),
    )
    .orderBy(
      asc(projects.name),
      asc(projects.id),
      // Show the newest if someone was on the same project more than once.
      desc(projectAssignments.assignedAt),
      desc(projectAssignments.id),
    );
  const found = new Map<string, Map<string, SearchReason>>();
  for (const { expertId, projectId, name, status, reason } of work) {
    const outcome = status === 'removed' ? reason : status;
    if (outcome === null || !Object.hasOwn(OUTCOMES, outcome)) continue;
    const mine = found.get(expertId) ?? new Map<string, SearchReason>();
    found.set(expertId, mine);
    if (mine.has(projectId)) continue;
    const detail = OUTCOMES[outcome as keyof typeof OUTCOMES];
    mine.set(projectId, { filter: 'project', label: name, detail });
  }
  return new Map(
    [...found].flatMap(([expertId, mine]) =>
      enough(mine.size, ids.length, how) ? [[expertId, [...mine.values()]]] : [],
    ),
  );
}

/** People whose tier in force is one of `tiers`, with the reason ops sees. */
async function matchTiers(
  tx: Tx,
  tiers: readonly (typeof QUALITY_TIERS)[number][],
  rows: readonly SearchRow[],
): Promise<Matches> {
  const found = await readExpertQualityTiers(
    tx,
    rows.map(({ expertId }) => expertId),
  );
  const matches: Matches = new Map();
  for (const { expertId } of rows) {
    const entry = found.get(expertId);
    if (entry === undefined || !tiers.includes(entry.tier)) continue;
    matches.set(expertId, [
      {
        filter: 'quality',
        label: TIER_LABELS[entry.tier],
        detail: pastPerformanceReason({
          tier: entry.tier,
          projectName: entry.projectName,
          score: entry.composite,
          tasks: entry.tasks,
        }),
      },
    ]);
  }
  return matches;
}

type SavedPass = {
  expert_id: string;
  assessment_id: string;
  title: string;
  score: string;
  /** The original record it was copied from. */
  source_kind: string;
  source_id: string;
};

/**
 * Whether a saved pass was copied from the newest decision in the original
 * records. They're copied a little later, so an older pass could still be
 * saved after a newer fail, or after a newer pass with a lower score. A newer
 * decision counts even if it's expired or in the future, so an older pass never
 * beats it.
 */
async function isNewestDecision(
  tx: Tx,
  { expert_id: expertId, assessment_id: assessmentId, source_kind, source_id }: SavedPass,
): Promise<boolean> {
  const decisions = [];
  for (const kind of ['assessment', 'project_test'] as const) {
    const decision = await readAssessmentResultCandidate(tx, { expertId, assessmentId, kind });
    if (decision !== null) decisions.push(decision);
  }
  const [first, second] = decisions;
  if (first === undefined) return false;
  let newest = first;
  if (second !== undefined) {
    // Both times are exact database text. On a tie, the project test counts, as in ranking.
    const [order] = await tx.execute<{ newer: boolean }>(
      sql`SELECT ${first.decidedAt}::timestamptz > ${second.decidedAt}::timestamptz AS newer`,
    );
    newest = order?.newer === true ? first : second;
  }
  return (
    newest.status === 'passed' &&
    newest.source.kind === source_kind &&
    newest.source.id === source_id
  );
}

export interface SearchWork {
  /** How many more matches are needed, including the extra one that proves there's another page. */
  wanted: number;
  /** Saved passes this request has checked against their original records. */
  checked: number;
  /** One person's passes are always checked together, so a request can go over this only for the first. */
  maxPasses: number;
  deadline: AbortSignal | undefined;
}

/**
 * Checks people newest first, and stops once there are enough matches. If the
 * next person's passes would go over the limit, `stopped` is true, and
 * `checkedTo` is the last person it fully checked (null if none in this batch).
 * The first person with any passes is always checked, so a search can't get stuck.
 */
async function matchScore(
  tx: Tx,
  score: NonNullable<SearchInput['score']>,
  rows: readonly SearchRow[],
  now: string,
  work: SearchWork,
): Promise<{ matches: Matches; stopped: boolean; checkedTo: string | null }> {
  const results = await tx.execute<SavedPass>(sql`
    SELECT r.expert_id, r.assessment_id, a.title, r.score::text AS score,
           r.source_kind, r.source_id
    FROM (${rankedAssessmentResultsSql({
      asOf: sql`${now}::timestamptz`,
      expertIds: rows.map(({ expertId }) => expertId),
      ...(score.assessmentId === null ? {} : { assessmentIds: [score.assessmentId] }),
    })}) r
    JOIN ${assessments} a ON a.id = r.assessment_id
    WHERE r.status = 'passed' AND r.score >= ${score.minimum}
    ORDER BY r.expert_id, a.title, a.id
  `);
  const passes = new Map<string, SavedPass[]>();
  for (const result of results) {
    passes.set(result.expert_id, [...(passes.get(result.expert_id) ?? []), result]);
  }
  const matches: Matches = new Map();
  let checkedTo: string | null = null;
  for (const { expertId } of rows) {
    if (matches.size >= work.wanted) break;
    const mine = passes.get(expertId) ?? [];
    const isOver = mine.length > 0 && work.checked + mine.length > work.maxPasses;
    if (isOver && work.checked > 0) {
      return { matches, stopped: true, checkedTo };
    }
    const reasons: SearchReason[] = [];
    for (const result of mine) {
      checkRequestDeadline(work.deadline);
      work.checked += 1;
      if (!(await isNewestDecision(tx, result))) continue;
      reasons.push({
        filter: 'score',
        label: result.title,
        detail: `${Number(result.score)} out of 100, passed`,
      });
    }
    if (reasons.length > 0) matches.set(expertId, reasons);
    checkedTo = expertId;
  }
  return { matches, stopped: false, checkedTo };
}

/**
 * Who matches every kind of filter in this batch, in order. Each step only
 * checks who's left, and the slow check of original records comes last.
 */
export async function findMatches(
  tx: Tx,
  input: SearchInput,
  batch: readonly Person[],
  now: string,
  work: SearchWork,
): Promise<{ rows: SearchRow[]; stopped: boolean; checkedTo: string | null }> {
  const people = new Map(batch.map((person) => [person.expertId, person]));
  let rows = batch.map(({ expertId, name, poolStatus }): SearchRow => ({
    expertId,
    name,
    poolStatus,
    reasons: [],
  }));
  for (const field of ['skills', 'domains'] as const) {
    if (rows.length === 0 || input[field].terms.length === 0) continue;
    checkRequestDeadline(work.deadline);
    rows = keepMatches(rows, await matchAllTerms(tx, input, field, rows, people));
  }
  if (rows.length > 0 && input.projects.ids.length > 0) {
    checkRequestDeadline(work.deadline);
    rows = keepMatches(rows, await matchProjects(tx, input, rows));
  }
  if (rows.length > 0 && input.tiers !== undefined && input.tiers.length > 0) {
    checkRequestDeadline(work.deadline);
    rows = keepMatches(rows, await matchTiers(tx, input.tiers, rows));
  }
  if (rows.length === 0 || input.score === null) return { rows, stopped: false, checkedTo: null };
  checkRequestDeadline(work.deadline);
  const { matches, ...rest } = await matchScore(tx, input.score, rows, now, work);
  return { rows: keepMatches(rows, matches), ...rest };
}

const MAX_OPTIONS = 200;

/**
 * Past projects and tests ops can search by. Each list has at most 200, newest
 * first. Work that ended for a private reason doesn't add a project to the list.
 */
export async function loadOptions(tx: Tx) {
  const tests = await tx
    .select({ id: assessments.id, title: assessments.title })
    .from(assessments)
    .where(sql`${assessments.status} <> 'draft'`)
    .orderBy(desc(assessments.createdAt), desc(assessments.id))
    .limit(MAX_OPTIONS + 1);
  const used = await tx
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(
      exists(
        tx
          .select({ id: projectAssignments.id })
          .from(projectAssignments)
          .where(and(eq(projectAssignments.projectId, projects.id), isSharedOutcome)),
      ),
    )
    .orderBy(desc(projects.createdAt), desc(projects.id))
    .limit(MAX_OPTIONS + 1);
  return {
    assessments: tests.slice(0, MAX_OPTIONS),
    projects: used.slice(0, MAX_OPTIONS),
    more: { assessments: tests.length > MAX_OPTIONS, projects: used.length > MAX_OPTIONS },
  };
}
