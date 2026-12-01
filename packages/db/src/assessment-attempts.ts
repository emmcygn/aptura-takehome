import { and, eq, inArray, isNotNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { Db, Tx } from './client.js';
import { assertTransaction, lockUserRows } from './expert-lock.js';
import { assessmentAttempts, assessments, assessmentVersions, users } from './schema/index.js';

const cutoffGraceMs = 5_000;
const exactUtcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})(\d{3})Z$/;

/** Encode a database instant without going through the driver's Date decoder. */
export function assessmentTimestampText<T extends string | null = string>(
  value: SQLWrapper,
): SQL<T> {
  return sql<T>`to_char((${value}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Use the exact cutoff for SQL predicates and timestamp writes. */
export function assessmentAttemptCutoffSql(dueAt: SQLWrapper): SQL {
  return sql`((${dueAt})::timestamptz + ${sql.raw(String(cutoffGraceMs))} * interval '1 millisecond')`;
}

/** Round cutoff up to a clock tick. Text must be the exact UTC database encoding. */
export function getAttemptCutoff(dueAt: Date | string | null): Date | null {
  if (dueAt === null) return null;
  const exact = typeof dueAt === 'string' ? exactUtcTimestamp.exec(dueAt) : null;
  const millisText = exact === null ? null : `${exact[1]}Z`;
  const due = dueAt instanceof Date ? dueAt : new Date(millisText ?? NaN);
  if (
    !Number.isFinite(due.getTime()) ||
    due.getUTCFullYear() < 1 ||
    due.getUTCFullYear() > 9999 ||
    (millisText !== null && (due.toISOString() !== millisText || exact?.[0] !== dueAt))
  ) {
    throw new RangeError('Invalid assessment due time');
  }
  return new Date(due.getTime() + cutoffGraceMs + Number(exact !== null && exact[2] !== '000'));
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
      startedAt: assessmentTimestampText<string>(assessmentAttempts.startedAt),
      dueAt: assessmentTimestampText<string | null>(assessmentAttempts.dueAt),
      submittedAt: assessmentTimestampText<string | null>(assessmentAttempts.submittedAt),
      decidedAt: assessmentTimestampText<string | null>(assessmentAttempts.gradedAt),
      status: assessmentAttempts.status,
      awaiting: assessmentAttempts.awaiting,
      endReason: assessmentAttempts.endReason,
      endedAt: assessmentTimestampText<string | null>(assessmentAttempts.endedAt),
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

/** Exact retry instant from the most recent known non-voided end and its pinned cooldown. */
export async function readAssessmentRetryAt(
  tx: Tx,
  expertId: string,
  assessmentId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({
      retryAt: assessmentTimestampText<string | null>(sql`
        ${assessmentAttempts.endedAt} + nullif(${assessmentVersions.retakeCooldownHours}, 0) * interval '1 hour'
      `),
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
  return row?.retryAt ?? null;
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

/**
 * Void a saved attempt after locking its owner and any users referenced by the caller.
 * The caller authorizes the correction and records its event in this transaction.
 * Call before locking other rows, or with the complete user lock set already held.
 */
export async function voidAssessmentAttempt(
  tx: Tx,
  attemptId: string,
  referenceOnlyUserIds: readonly string[] = [],
): Promise<'voided' | 'already_voided' | 'not_found' | 'erased'> {
  assertTransaction(tx);
  if (
    typeof attemptId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(attemptId)
  ) {
    return 'not_found';
  }
  const [owner] = await tx
    .select({ expertId: assessmentAttempts.expertId })
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, attemptId));
  if (owner === undefined) return 'not_found';

  const people = await lockUserRows(tx, [owner.expertId], referenceOnlyUserIds);
  const expert = people.get(owner.expertId);
  if (expert?.role !== 'expert') return 'not_found';
  if (expert.anonymizedAt !== null) return 'erased';

  const [attempt] = await tx
    .select({ expertId: assessmentAttempts.expertId, status: assessmentAttempts.status })
    .from(assessmentAttempts)
    .where(eq(assessmentAttempts.id, attemptId))
    .for('no key update');
  if (attempt?.expertId !== owner.expertId) return 'not_found';
  if (attempt.status === 'voided') return 'already_voided';

  await tx
    .update(assessmentAttempts)
    .set({ status: 'voided' })
    .where(eq(assessmentAttempts.id, attemptId));
  return 'voided';
}
