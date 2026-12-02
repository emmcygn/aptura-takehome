import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { assessmentTimestampText } from './assessment-attempts.js';
import type { Db, Tx } from './client.js';
import type { StepKind, StepResultStatus } from './enums.js';
import { assessmentResultBaselines, expertStepResults } from './schema/applications.js';

export type TestStepKind = Extract<StepKind, 'assessment' | 'project_test'>;
export type ResultSource = { kind: 'attempt'; id: string } | { kind: 'baseline'; id: string };

export interface CurrentResult {
  resultId: string;
  expertId: string;
  assessmentId: string;
  kind: TestStepKind;
  status: StepResultStatus;
  score: number | null;
  decidedAt: Date;
  expiresAt: Date | null;
  updatedAt: Date;
  source: ResultSource;
}

export interface ResultsScope {
  asOf: Date;
  expertIds?: readonly string[];
  assessmentIds?: readonly string[];
}

export type ExpertPassState =
  | { status: 'current' | 'expired'; decidedAt: Date; expiresAt: Date | null }
  | { status: 'not_a_pass' | 'missing' };

type ResultKey = { expertId: string; assessmentId: string; kind: TestStepKind };

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function distinctIds(ids: readonly string[]): string[] {
  return [
    ...new Set(
      ids.map((id) => {
        if (typeof id !== 'string' || !uuidPattern.test(id))
          throw new TypeError('Invalid result scope ID');
        return id.toLowerCase();
      }),
    ),
  ];
}

function time(value: Date | SQL): SQL {
  return value instanceof Date ? sql`${value.toISOString()}::timestamptz` : value;
}

// Convert only view values. PostgreSQL's default timestamp text can be parsed
// as a different year by JavaScript for dates near the lower bound.
function resultDate(value: SQLWrapper) {
  return sql`floor(extract(epoch FROM ${value}) * 1000)`.mapWith(
    (millis: string) => new Date(Number(millis)),
  );
}

function filter(column: SQL, ids: readonly string[] | undefined): SQL {
  if (ids === undefined) return sql``;
  const values = distinctIds(ids);
  if (values.length === 0) return sql`AND false`;
  return sql`AND ${column} IN (${sql.join(
    values.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

// Add integer days in UTC so the expiry instant is independent of the session time zone.
const attemptExpiry = sql`
  CASE WHEN a.passed AND v.result_valid_days IS NOT NULL THEN
    ((a.graded_at AT TIME ZONE 'UTC') + make_interval(days => v.result_valid_days)) AT TIME ZONE 'UTC'
  END
`;

const attemptKind = sql`
  CASE WHEN a.application_step_id IS NOT NULL AND js.assessment_id = a.assessment_id THEN js.kind
       WHEN a.application_step_id IS NULL AND a.project_id IS NOT NULL THEN 'project_test'
  END
`;

const attemptRelations = sql`
  FROM public.assessment_attempts a
  JOIN public.assessment_versions v ON v.id = a.assessment_version_id
  LEFT JOIN public.application_steps s ON s.id = a.application_step_id
  LEFT JOIN public.job_steps js ON js.id = s.job_step_id
`;

const attemptDecided = sql`a.status IN ('graded', 'expired') AND a.passed IS NOT NULL AND a.graded_at IS NOT NULL`;

/** One saved projection per expert, kind and assessment, validated against its exact source. */
export function currentAssessmentResultsSql(
  scope: Omit<ResultsScope, 'asOf'> & { asOf: Date | SQL },
): SQL {
  return sql`
    SELECT r.id AS result_id, r.expert_id, r.assessment_id, r.kind, r.status, r.score,
           r.decided_at, r.expires_at, r.updated_at,
           CASE WHEN r.source_attempt_id IS NOT NULL THEN 'attempt' ELSE 'baseline' END AS source_kind,
           coalesce(r.source_attempt_id, r.source_baseline_id) AS source_id
    FROM public.expert_step_results r
    JOIN public.users u ON u.id = r.expert_id AND u.anonymized_at IS NULL
    CROSS JOIN (SELECT ${time(scope.asOf)} AS as_of) clock
    WHERE r.kind IN ('assessment', 'project_test')
      AND r.decided_at <= clock.as_of AND (r.expires_at IS NULL OR r.expires_at > clock.as_of)
      ${filter(sql`r.expert_id`, scope.expertIds)}
      ${filter(sql`r.assessment_id`, scope.assessmentIds)}
      AND (
        EXISTS (
          SELECT 1 ${attemptRelations}
          WHERE a.id = r.source_attempt_id
            AND a.expert_id = r.expert_id AND a.assessment_id = r.assessment_id AND ${attemptKind} = r.kind
            AND ${attemptDecided}
            AND a.graded_at = r.decided_at AND a.passed = (r.status = 'passed')
            AND a.final_score IS NOT DISTINCT FROM r.score
            AND (${attemptExpiry}) IS NOT DISTINCT FROM r.expires_at
        )
        OR EXISTS (
          SELECT 1 FROM public.assessment_result_baselines b
          WHERE b.id = r.source_baseline_id
            AND (b.expert_id, b.assessment_id, b.kind, b.status, b.decided_at) =
                (r.expert_id, r.assessment_id, r.kind, r.status, r.decided_at)
            AND b.score IS NOT DISTINCT FROM r.score AND b.expires_at IS NOT DISTINCT FROM r.expires_at
        )
      )
  `;
}

/** Ranking chooses one valid result per expert and assessment across both step kinds. */
export function rankedAssessmentResultsSql(
  scope: Parameters<typeof currentAssessmentResultsSql>[0],
): SQL {
  return sql`
    SELECT DISTINCT ON (expert_id, assessment_id) r.*
    FROM (${currentAssessmentResultsSql(scope)}) r
    ORDER BY expert_id, assessment_id, decided_at DESC, (kind = 'project_test') DESC, result_id DESC
  `;
}

async function getCurrent(
  db: Db | Tx,
  scope: ResultsScope & { expertIds: readonly string[] },
): Promise<CurrentResult[]> {
  const expertIds = distinctIds(scope.expertIds);
  if (expertIds.length > 500) throw new RangeError('At most 500 experts may be requested');
  const rows = await db
    .select({
      resultId: sql<string>`r.result_id`,
      expertId: sql<string>`r.expert_id`,
      assessmentId: sql<string>`r.assessment_id`,
      kind: sql<TestStepKind>`r.kind`,
      status: sql<StepResultStatus>`r.status`,
      score: sql`r.score`.mapWith(expertStepResults.score),
      decidedAt: resultDate(sql`r.decided_at`),
      expiresAt: resultDate(sql`r.expires_at`) as SQL<Date | null>,
      updatedAt: sql`r.updated_at`.mapWith(expertStepResults.updatedAt),
      sourceKind: sql<ResultSource['kind']>`r.source_kind`,
      sourceId: sql<string>`r.source_id`,
    })
    .from(sql`(${currentAssessmentResultsSql({ ...scope, expertIds })}) r`)
    .orderBy(
      sql`r.expert_id, r.assessment_id, r.decided_at DESC, (r.kind = 'project_test') DESC, r.result_id DESC`,
    );
  return rows.map(({ sourceKind, sourceId, ...row }) => ({
    ...row,
    source: { kind: sourceKind, id: sourceId },
  }));
}

async function getPassState(
  db: Db | Tx,
  input: {
    expertId: string;
    assessmentId: string;
    stepKind: TestStepKind;
    source: ResultSource;
    asOf: Date;
  },
): Promise<ExpertPassState> {
  distinctIds([input.expertId, input.assessmentId, input.source.id]);
  const source =
    input.source.kind === 'attempt'
      ? sql`SELECT a.expert_id, a.assessment_id, ${attemptKind} AS kind,
                 ${attemptDecided} AND a.passed AS passed, a.graded_at AS decided_at, ${attemptExpiry} AS expires_at
          ${attemptRelations} WHERE a.id = ${input.source.id}::uuid`
      : sql`SELECT expert_id, assessment_id, kind, status = 'passed' AS passed, decided_at, expires_at
           FROM public.assessment_result_baselines WHERE id = ${input.source.id}::uuid`;
  const [row] = await db.select({
    status: sql<ExpertPassState['status']>`CASE
      WHEN s.passed IS NOT TRUE THEN 'not_a_pass'
      WHEN s.decided_at > clock.as_of THEN 'missing'
      WHEN s.expires_at <= clock.as_of THEN 'expired'
      ELSE 'current'
    END`,
    decidedAt: resultDate(sql`s.decided_at`),
    expiresAt: resultDate(sql`s.expires_at`) as SQL<Date | null>,
  }).from(sql`(${source}) s
    JOIN public.users u ON u.id = s.expert_id AND u.anonymized_at IS NULL
    CROSS JOIN (SELECT ${time(input.asOf)} AS as_of) clock
    WHERE s.expert_id = ${input.expertId}::uuid AND s.assessment_id = ${input.assessmentId}::uuid
          AND s.kind = ${input.stepKind}
  `);
  if (row?.status === 'current' || row?.status === 'expired') {
    return { status: row.status, decidedAt: row.decidedAt, expiresAt: row.expiresAt };
  }
  return { status: row?.status ?? 'missing' };
}

export const assessmentResults = { getCurrent, getPassState };

/**
 * Read the decision to project, including historical decisions that may be expired.
 * Bind the exact timestamp strings in SQL as timestamptz when writing or comparing.
 */
export async function readAssessmentResultCandidate(db: Db | Tx, key: ResultKey) {
  distinctIds([key.expertId, key.assessmentId]);
  const [row] = await db.select({
    sourceKind: sql<ResultSource['kind']>`c.source_kind`,
    sourceId: sql<string>`c.source_id`,
    status: sql<StepResultStatus>`c.status`,
    score: sql`c.score`.mapWith(expertStepResults.score),
    decidedAt: assessmentTimestampText<string>(sql`c.decided_at`),
    expiresAt: assessmentTimestampText<string | null>(sql`c.expires_at`),
    sourceApplicationId: sql<string | null>`c.source_application_id`,
  }).from(sql`(
    (SELECT 'attempt' AS source_kind, a.id AS source_id,
            CASE WHEN a.passed THEN 'passed' ELSE 'failed' END AS status,
            a.final_score AS score, a.graded_at AS decided_at, ${attemptExpiry} AS expires_at,
            a.application_id AS source_application_id
     ${attemptRelations}
     WHERE a.expert_id = ${key.expertId}::uuid AND a.assessment_id = ${key.assessmentId}::uuid
       AND ${attemptKind} = ${key.kind} AND ${attemptDecided}
     ORDER BY a.attempt_number DESC LIMIT 1)
    UNION ALL
    SELECT 'baseline', id, status, score, decided_at, expires_at, source_application_id
    FROM ${assessmentResultBaselines}
    WHERE expert_id = ${key.expertId}::uuid AND assessment_id = ${key.assessmentId}::uuid AND kind = ${key.kind}
  ) c
  WHERE EXISTS (SELECT 1 FROM public.users WHERE id = ${key.expertId}::uuid AND anonymized_at IS NULL)
  ORDER BY c.decided_at DESC, (c.source_kind = 'attempt') DESC LIMIT 1`);
  if (row === undefined) return null;
  const { sourceKind, sourceId, ...decision } = row;
  const source: ResultSource = { kind: sourceKind, id: sourceId };
  return { ...decision, source };
}

/** Newest original decision and its exact saved match, without a clock filter. */
export async function readNewestAssessmentDecisions(
  db: Db | Tx,
  scope: { expertIds: readonly string[]; assessmentIds: readonly string[] },
) {
  const expertIds = distinctIds(scope.expertIds);
  const assessmentIds = distinctIds(scope.assessmentIds);
  if (expertIds.length > 500) throw new RangeError('At most 500 experts may be requested');
  if (expertIds.length === 0 || assessmentIds.length === 0) return [];

  const rows = await db
    .select({
      expertId: sql<string>`c.expert_id`,
      assessmentId: sql<string>`c.assessment_id`,
      kind: sql<TestStepKind>`c.kind`,
      sourceKind: sql<ResultSource['kind']>`c.source_kind`,
      sourceId: sql<string>`c.source_id`,
      status: sql<StepResultStatus>`c.status`,
      score: sql`c.score`.mapWith(expertStepResults.score),
      decidedAt: assessmentTimestampText<string>(sql`c.decided_at`),
      expiresAt: assessmentTimestampText<string | null>(sql`c.expires_at`),
      savedResultId: sql<string | null>`r.id`,
    })
    .from(
      sql`(
    WITH attempts AS (
      SELECT a.expert_id, a.assessment_id, ${attemptKind} AS kind, 'attempt' AS source_kind,
             a.id AS source_id, CASE WHEN a.passed THEN 'passed' ELSE 'failed' END AS status,
             a.final_score AS score, a.graded_at AS decided_at, ${attemptExpiry} AS expires_at,
             a.attempt_number
      ${attemptRelations}
      WHERE ${attemptDecided}
        ${filter(sql`a.expert_id`, expertIds)} ${filter(sql`a.assessment_id`, assessmentIds)}
    ), sources AS (
      (SELECT DISTINCT ON (expert_id, assessment_id, kind)
              expert_id, assessment_id, kind, source_kind, source_id, status, score, decided_at, expires_at
       FROM attempts WHERE kind IN ('assessment', 'project_test')
       ORDER BY expert_id, assessment_id, kind, attempt_number DESC)
      UNION ALL
      SELECT b.expert_id, b.assessment_id, b.kind, 'baseline', b.id, b.status, b.score, b.decided_at, b.expires_at
      FROM ${assessmentResultBaselines} b WHERE true
        ${filter(sql`b.expert_id`, expertIds)} ${filter(sql`b.assessment_id`, assessmentIds)}
    )
    SELECT DISTINCT ON (s.expert_id, s.assessment_id) s.*
    FROM sources s JOIN public.users u ON u.id = s.expert_id AND u.anonymized_at IS NULL
    ORDER BY s.expert_id, s.assessment_id, s.decided_at DESC,
             (s.kind = 'project_test') DESC, (s.source_kind = 'attempt') DESC
  ) c
  LEFT JOIN public.expert_step_results r
    ON (r.expert_id, r.assessment_id, r.kind, r.status, r.decided_at) =
       (c.expert_id, c.assessment_id, c.kind, c.status, c.decided_at)
   AND r.score IS NOT DISTINCT FROM c.score AND r.expires_at IS NOT DISTINCT FROM c.expires_at
   AND CASE c.source_kind
         WHEN 'attempt' THEN r.source_attempt_id = c.source_id
         WHEN 'baseline' THEN r.source_baseline_id = c.source_id
       END`,
    )
    .orderBy(sql`c.expert_id, c.assessment_id`);

  return rows.map(({ sourceKind, sourceId, ...decision }) => ({
    ...decision,
    source: { kind: sourceKind, id: sourceId },
  }));
}
