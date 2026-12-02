import { assessmentAdjustments, type Tx } from '@aptura/db';
import { and, desc, eq } from 'drizzle-orm';

/**
 * Extra time that was already decided. Nothing here can ask for it or change
 * it. The caller holds the expert's user row.
 */
export async function readExtraTime(tx: Tx, expertId: string, assessmentId: string) {
  const rows = await tx
    .select({ status: assessmentAdjustments.status, percent: assessmentAdjustments.percent })
    .from(assessmentAdjustments)
    .where(
      and(
        eq(assessmentAdjustments.expertId, expertId),
        eq(assessmentAdjustments.assessmentId, assessmentId),
      ),
    )
    .orderBy(desc(assessmentAdjustments.createdAt), desc(assessmentAdjustments.id));
  const approved = rows.find(({ status }) => status === 'approved');
  if (approved !== undefined) return { status: 'approved' as const, percent: approved.percent };
  const latest = rows.find(({ status }) => status === 'requested' || status === 'declined');
  return {
    status:
      latest?.status === 'requested' || latest?.status === 'declined' ? latest.status : 'none',
    percent: null,
  } as const;
}

/** Locks the approval, so it can't change before the deadline that uses it is saved. */
export function lockExtraTime(tx: Tx, expertId: string, assessmentId: string) {
  return tx
    .select({ id: assessmentAdjustments.id })
    .from(assessmentAdjustments)
    .where(
      and(
        eq(assessmentAdjustments.expertId, expertId),
        eq(assessmentAdjustments.assessmentId, assessmentId),
        eq(assessmentAdjustments.status, 'approved'),
      ),
    )
    .for('share');
}

/** The limit with extra time, in milliseconds. Whole percentages keep it exact. */
export const limitWithExtraMs = (seconds: number, percent: number | null) =>
  seconds * 10 * (100 + (percent ?? 0));
