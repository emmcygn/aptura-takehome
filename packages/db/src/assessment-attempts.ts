import { and, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { Db, Tx } from './client.js';
import { assessmentAttempts, assessments, assessmentVersions, users } from './schema/index.js';

/** Use the persisted due time and the same grace period for every cutoff check. */
export function getAttemptCutoff(dueAt: Date | null): Date | null {
  return dueAt === null ? null : new Date(dueAt.getTime() + 5_000);
}

export function assessmentAttemptsRemainingSql(
  expertId: string | SQL,
  versionId: string | SQL,
): SQL<number | null> {
  return sql<
    number | null
  >`public.assessment_attempts_remaining(${expertId}::uuid, ${versionId}::uuid)`;
}

export async function getRemainingAssessmentAttempts(
  db: Db | Tx,
  expertId: string,
  versionId: string,
): Promise<number | null> {
  const [row] = await db.execute<{ remaining: number | null }>(
    sql`SELECT ${assessmentAttemptsRemainingSql(expertId, versionId)} AS remaining`,
  );
  if (row === undefined) throw new Error('Attempt quota is unavailable');
  return row.remaining;
}

/** Saved inputs for Start. The insert trigger performs the authoritative quota check. */
export async function readLatestAssessmentVersionQuota(
  db: Db | Tx,
  expertId: string,
  assessmentId: string,
) {
  const [row] = await db.select({
    versionId: sql<string>`v.id`,
    remaining: sql<number | null>`q.remaining`,
    used: sql<number | null>`q.used`,
    grantCount: sql<number | null>`q.grant_count`,
  }).from(sql`(
    SELECT id FROM public.assessment_versions
    WHERE assessment_id = ${assessmentId}::uuid AND published_at IS NOT NULL
    ORDER BY version DESC LIMIT 1
  ) v
  CROSS JOIN LATERAL public.assessment_attempts_remaining(${expertId}::uuid, v.id, NULL::uuid) q`);
  return row ?? null;
}

/** Read only progress inputs, with ownership and erasure enforced by the statement. */
export async function readSavedAssessmentAttempts(
  db: Db | Tx,
  expertId: string,
  attemptIds: readonly string[],
) {
  if (attemptIds.length === 0) return [];
  return db
    .select({
      attemptId: assessmentAttempts.id,
      assessmentId: assessmentAttempts.assessmentId,
      assessmentKind: assessments.kind,
      versionId: assessmentAttempts.assessmentVersionId,
      attemptNumber: assessmentAttempts.attemptNumber,
      startedAt: assessmentAttempts.startedAt,
      dueAt: assessmentAttempts.dueAt,
      submittedAt: assessmentAttempts.submittedAt,
      decidedAt: assessmentAttempts.gradedAt,
      status: assessmentAttempts.status,
      awaiting: assessmentAttempts.awaiting,
      endReason: assessmentAttempts.endReason,
      endedAt: assessmentAttempts.endedAt,
      failureCode: assessmentAttempts.failureCode,
      passed: assessmentAttempts.passed,
      score: assessmentAttempts.finalScore,
      resultValidDays: assessmentVersions.resultValidDays,
    })
    .from(assessmentAttempts)
    .innerJoin(
      users,
      sql`${users.id} = ${assessmentAttempts.expertId} AND ${users.anonymizedAt} IS NULL`,
    )
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .innerJoin(
      assessmentVersions,
      eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
    )
    .where(
      and(eq(assessmentAttempts.expertId, expertId), inArray(assessmentAttempts.id, attemptIds)),
    )
    .orderBy(assessmentAttempts.attemptNumber, assessmentAttempts.id);
}

/** Call with the expert locked, including when the latest sitting was voided. */
export async function nextAssessmentAttemptNumber(
  tx: Tx,
  expertId: string,
  assessmentId: string,
): Promise<number> {
  const [last] = await tx
    .select({ attemptNumber: assessmentAttempts.attemptNumber })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.assessmentId, assessmentId),
      ),
    )
    .orderBy(sql`${assessmentAttempts.attemptNumber} DESC`)
    .limit(1);
  return (last?.attemptNumber ?? 0) + 1;
}

/** Cooldown remains pinned to the most recent non-voided end, even after a grant. */
export async function readAssessmentRetryAt(
  tx: Tx,
  expertId: string,
  assessmentId: string,
): Promise<Date | null> {
  const [row] = await tx
    .select({
      endedAt: assessmentAttempts.endedAt,
      cooldown: assessmentVersions.retakeCooldownHours,
    })
    .from(assessmentAttempts)
    .innerJoin(
      assessmentVersions,
      eq(assessmentVersions.id, assessmentAttempts.assessmentVersionId),
    )
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.assessmentId, assessmentId),
        isNotNull(assessmentAttempts.endedAt),
        sql`${assessmentAttempts.status} <> 'voided'`,
      ),
    )
    .orderBy(sql`${assessmentAttempts.endedAt} DESC`, sql`${assessmentAttempts.attemptNumber} DESC`)
    .limit(1);
  if (row?.endedAt == null || row.cooldown == null || row.cooldown === 0) return null;
  return new Date(row.endedAt.getTime() + row.cooldown * 3_600_000);
}

/** Sample the database clock after taking the command's locks. */
export async function assessmentClock(tx: Tx): Promise<Date> {
  const [row] = await tx
    .select({
      asOf: sql`date_trunc('milliseconds', clock_timestamp())`.mapWith(
        assessmentAttempts.startedAt,
      ),
    })
    .from(sql`(VALUES (1)) AS clock_source(unused)`);
  if (row === undefined) throw new Error('Assessment clock is unavailable');
  return row.asOf;
}
