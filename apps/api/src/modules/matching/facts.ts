import {
  applications,
  expertProfiles,
  jobs,
  jobSteps,
  profileFields,
  projectAssignments,
  projectMatchRules,
  projects,
  readExpertQualityTiers,
  readNewestAssessmentDecisions,
  users,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors/app-error.js';
import type { ExpertFacts, MatchResultFact, ProjectFacts } from '../../talent/match/facts.js';
import {
  defaultRequirements,
  requirementsSchema,
  type Requirement,
} from '../../talent/requirements.js';
import { sharedTags, type ClaimField, type SharedTag } from '../../talent/shared.js';
import { canonicalTag, isKnownTerm } from '../../talent/taxonomy/index.js';

/** Experts read at a time. The shared results query accepts at most 500 IDs. */
export const FACTS_BATCH = 500;

export const READY_STATUSES = ['ready', 'staffed'] as const;
export const PIPELINE_STATUSES = [
  'submitted',
  'in_assessment',
  'passed',
  'offered',
  'onboarding',
] as const;

/** What one person's ranking row needs, plus the facts it is worked out from. */
export interface Candidate {
  facts: ExpertFacts;
  name: string;
  /** Original decision data used only by the pagination digest. */
  decisions: (Omit<
    Awaited<ReturnType<typeof readNewestAssessmentDecisions>>[number],
    'savedResultId'
  > & { savedMatch: boolean })[];
}

export function projectNotFound(): AppError {
  return new AppError({
    code: 'NOT_FOUND',
    reason: 'project_not_found',
    message: 'This project does not exist.',
  });
}

/** The same rule for the same project tag always has the same ID. */
function defaultRuleId(projectId: string, kind: string, tag: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([projectId, kind, tag]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Only a known work term can be a rule. A rule about who someone is never can. */
export function isAllowedRule(tag: string, kind: 'skill' | 'domain'): boolean {
  return isKnownTerm(tag, kind) && !/[\f\r\n]/u.test(tag);
}

export interface SavedRules {
  items: Requirement[];
  source: 'saved' | 'project';
  revision: number;
  /**
   * How many of the project's own tags were left out, because they aren't
   * known work terms. A saved rule is never left out.
   */
  ignored: number;
}

/** Never says what the rule is, because it could be a personal detail. */
function unsupportedRule(): AppError {
  return new AppError({
    code: 'CONFLICT',
    reason: 'unsupported_rule',
    message:
      'This project has a saved rule we can’t use, so we can’t rank anyone or change its rules yet. Ask the Aptura team to correct the rule.',
  });
}

/**
 * Reads saved rules by their standard names, with no repeats. They decide who
 * is ranked, so if even one can't be used, this refuses them all. Leaving a
 * rule out would rank people by rules nobody chose.
 */
export function readSavedRules(saved: unknown): Requirement[] {
  const parsed = requirementsSchema.safeParse(saved);
  if (!parsed.success) throw unsupportedRule();
  const rules = new Map<string, Requirement>();
  for (const item of parsed.data) {
    if (!('tag' in item)) {
      rules.set(item.kind, item);
      continue;
    }
    if (!isAllowedRule(item.tag, item.kind)) throw unsupportedRule();
    const rule = { ...item, tag: canonicalTag(item.tag, item.kind) };
    const key = `${rule.kind}:${rule.tag}`;
    const earlier = rules.get(key);
    if (earlier === undefined) {
      rules.set(key, rule);
    } else if ('importance' in earlier && 'importance' in rule && rule.importance === 'required') {
      // If either name made it required, it stays required.
      rules.set(key, { ...earlier, importance: 'required' });
    }
  }
  return [...rules.values()];
}

export async function loadRules(
  tx: Tx,
  projectId: string,
): Promise<{ name: string; rules: SavedRules }> {
  const [row] = await tx
    .select({
      name: projects.name,
      requiredSkills: projects.requiredSkills,
      requiredDomains: projects.requiredDomains,
      items: projectMatchRules.items,
      revision: projectMatchRules.revision,
    })
    .from(projects)
    .leftJoin(projectMatchRules, eq(projectMatchRules.projectId, projects.id))
    .where(eq(projects.id, projectId));
  if (row === undefined) throw projectNotFound();
  if (row.revision !== null) {
    const items = readSavedRules(row.items);
    return {
      name: row.name,
      rules: { items, source: 'saved', revision: row.revision, ignored: 0 },
    };
  }
  // These tags did not come through the rule editor, so check them here too.
  // Using standard names means two names for one term make one rule.
  const allowed = (tags: readonly string[], kind: 'skill' | 'domain') =>
    tags.filter((tag) => isAllowedRule(tag, kind)).map((tag) => canonicalTag(tag, kind));
  const tags = {
    requiredSkills: allowed(row.requiredSkills, 'skill'),
    requiredDomains: allowed(row.requiredDomains, 'domain'),
  };
  const items = defaultRequirements(tags, (kind, tag) => defaultRuleId(projectId, kind, tag));
  const ignored =
    row.requiredSkills.length +
    row.requiredDomains.length -
    tags.requiredSkills.length -
    tags.requiredDomains.length;
  return { name: row.name, rules: { items, source: 'project', revision: 0, ignored } };
}

/** Assessments used by this project's published and closed jobs. */
export async function loadRelevantAssessments(tx: Tx, projectId: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ id: jobSteps.assessmentId })
    .from(jobSteps)
    .innerJoin(jobs, eq(jobs.id, jobSteps.jobId))
    .where(
      and(
        eq(jobs.projectId, projectId),
        inArray(jobs.status, ['published', 'closed']),
        inArray(jobSteps.kind, ['assessment', 'project_test']),
      ),
    );
  return rows.flatMap(({ id }) => (id === null ? [] : [id])).sort();
}

export interface CandidateScope {
  project: ProjectFacts;
  includePipeline: boolean;
  /** Exact database time, as text. JavaScript dates would lose microseconds. */
  asOf: string;
}

/** Everyone considered for the project, in expert ID order, after `afterId`. */
export async function loadCandidateIds(
  tx: Tx,
  { includePipeline }: Pick<CandidateScope, 'includePipeline'>,
  afterId: string | null,
): Promise<string[]> {
  const statuses = includePipeline
    ? [...READY_STATUSES, ...PIPELINE_STATUSES]
    : [...READY_STATUSES];
  const rows = await tx
    .selectDistinct({ id: applications.expertId })
    .from(applications)
    .innerJoin(users, eq(users.id, applications.expertId))
    .where(
      and(
        inArray(applications.status, statuses),
        sql`${users.anonymizedAt} IS NULL`,
        afterId === null ? undefined : gt(applications.expertId, afterId),
      ),
    )
    .orderBy(asc(applications.expertId))
    .limit(FACTS_BATCH);
  return rows.map(({ id }) => id);
}

function group<Row extends { expertId: string }>(rows: readonly Row[]): Map<string, Row[]> {
  const byExpert = new Map<string, Row[]>();
  for (const row of rows) {
    const list = byExpert.get(row.expertId);
    if (list === undefined) byExpert.set(row.expertId, [row]);
    else list.push(row);
  }
  return byExpert;
}

/**
 * Shared terms in a fixed order. So nothing else that's saved, including the
 * order, can change a result or the digest.
 */
function sharedFacts(
  field: ClaimField,
  saved: readonly { field: string; value: unknown }[],
  column: readonly string[],
): SharedTag[] {
  const value = saved.find((row) => row.field === field)?.value;
  return sharedTags(field, value, column).sort((a, b) =>
    a.value < b.value ? -1 : a.value > b.value ? 1 : 0,
  );
}

/**
 * Facts for up to 500 experts, in ID order, in a fixed number of queries. Run
 * it in one REPEATABLE READ transaction, so every batch sees the same moment.
 */
export async function loadCandidates(
  tx: Tx,
  scope: CandidateScope,
  expertIds: readonly string[],
): Promise<Candidate[]> {
  if (expertIds.length === 0) return [];
  if (expertIds.length > FACTS_BATCH) throw new RangeError('Too many experts in one batch');
  const ids = [...expertIds];
  const { project } = scope;

  const people = await tx
    .select({
      expertId: expertProfiles.userId,
      name: users.fullName,
      accountActive: sql<boolean>`${users.status} = 'active'`,
      poolActive: sql<boolean>`${expertProfiles.poolStatus} = 'active'`,
      weeklyHours: expertProfiles.weeklyHoursAvailable,
      skills: expertProfiles.skills,
      domains: expertProfiles.domains,
      onboarded: sql<boolean>`EXISTS (
        SELECT 1 FROM ${applications} a
        WHERE a.expert_id = ${expertProfiles.userId} AND a.status IN ('ready', 'staffed')
      )`,
    })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .where(and(inArray(expertProfiles.userId, ids), sql`${users.anonymizedAt} IS NULL`))
    .orderBy(asc(expertProfiles.userId));

  const fields = group(
    await tx
      .select({
        expertId: profileFields.expertId,
        field: profileFields.field,
        value: profileFields.value,
      })
      .from(profileFields)
      .where(
        and(
          inArray(profileFields.expertId, ids),
          inArray(profileFields.field, ['skills', 'domains']),
        ),
      )
      .orderBy(asc(profileFields.expertId), asc(profileFields.field)),
  );

  const assignments = group(
    await tx
      .select({
        expertId: projectAssignments.expertId,
        id: projectAssignments.id,
        projectId: projectAssignments.projectId,
        status: projectAssignments.status,
        reason: projectAssignments.removalReason,
        at: sql<string>`to_char(
          coalesce(${projectAssignments.endedAt}, ${projectAssignments.assignedAt}) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        skills: projects.requiredSkills,
        domains: projects.requiredDomains,
      })
      .from(projectAssignments)
      .innerJoin(projects, eq(projects.id, projectAssignments.projectId))
      .where(
        and(
          inArray(projectAssignments.expertId, ids),
          // Other reasons may reflect health, caring or an unproven concern, so they are never read.
          or(
            inArray(projectAssignments.status, ['active', 'completed']),
            inArray(projectAssignments.removalReason, ['project_ended', 'performance']),
          ),
        ),
      )
      .orderBy(asc(projectAssignments.expertId), asc(projectAssignments.id)),
  );

  const results = new Map<string, MatchResultFact[]>();
  const newest = await readNewestAssessmentDecisions(tx, {
    expertIds: ids,
    assessmentIds: project.assessmentIds,
  });
  const decisions = group(
    newest.map(({ savedResultId, ...decision }) => ({
      ...decision,
      savedMatch: savedResultId !== null,
    })),
  );
  for (const {
    expertId,
    assessmentId,
    kind,
    status,
    score,
    decidedAt,
    expiresAt,
    savedResultId,
  } of newest) {
    // A saved match's times always have four-digit years, so all these times are
    // fixed-width UTC text and compare exactly. Check for the match first.
    if (
      savedResultId === null ||
      decidedAt > scope.asOf ||
      (expiresAt !== null && expiresAt <= scope.asOf)
    )
      continue;
    const list = results.get(expertId) ?? [];
    list.push({ resultId: savedResultId, assessmentId, kind, status, score, decidedAt });
    results.set(expertId, list);
  }

  const quality = await readExpertQualityTiers(tx, ids);

  return people.map((person): Candidate => {
    const { expertId, name } = person;
    const saved = fields.get(expertId) ?? [];
    const work = assignments.get(expertId) ?? [];
    return {
      name,
      decisions: decisions.get(expertId) ?? [],
      facts: {
        expertId,
        accountActive: person.accountActive,
        poolActive: person.poolActive,
        onboarded: person.onboarded,
        assignedHere: work.some(
          ({ status, projectId }) => status === 'active' && projectId === project.projectId,
        ),
        weeklyHours: person.weeklyHours,
        // STUB(strand-1): hours come from `project_assignment_terms` once it
        // exists. Until then we do not know them, and never guess from pay.
        assignedHours: work.filter(({ status }) => status === 'active').map(() => null),
        skills: sharedFacts('skills', saved, person.skills),
        domains: sharedFacts('domains', saved, person.domains),
        // No rule can use years yet, so they're never read.
        years: null,
        results: results.get(expertId) ?? [],
        quality: (() => {
          const entry = quality.get(expertId);
          return entry === undefined
            ? null
            : {
                tier: entry.tier,
                projectName: entry.projectName,
                composite: entry.composite,
                tasks: entry.tasks,
              };
        })(),
        stints: work.flatMap(({ id, projectId, status, reason, at, skills, domains }) => {
          const outcome =
            status === 'removed'
              ? reason === 'performance' || reason === 'project_ended'
                ? reason
                : null
              : status;
          return outcome === null || (status === 'active' && projectId === project.projectId)
            ? []
            : [{ assignmentId: id, projectId, at, outcome, skills, domains }];
        }),
      },
    };
  });
}
