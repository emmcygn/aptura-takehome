import { and, eq, inArray, sql } from 'drizzle-orm';
import { readLatestAssessmentVersionQuota } from './assessment-attempts.js';
import type { Tx } from './client.js';
import { assertTransaction } from './expert-lock.js';
import { assessmentAttemptGrants, assessmentAttempts, users } from './schema/index.js';

type GrantInput = {
  expertId: string;
  actorId: string;
  assessmentId: string;
  requestId: string;
  inputHash: string;
  reason: string;
};

type TargetRefusal =
  | 'not_found'
  | 'account_blocked'
  | 'application_closed'
  | 'step_locked'
  | 'step_done'
  | 'result_pending'
  | 'project_not_active'
  | 'consent_required'
  | 'requirement_changed'
  | 'assessment_not_published'
  | 'already_passed'
  | 'result_updating';

type GrantOutcome =
  | { status: 'granted'; grantId: string; remaining: number }
  | {
      status: 'refused';
      reason:
        | TargetRefusal
        | 'wrong_role'
        | 'invalid_input'
        | 'request_id_reused'
        | 'attempts_available'
        | 'attempt_open'
        | 'grant_limit_reached';
    };

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const grantCap = 3;

/**
 * Grant under ordered user locks. The caller's read-only target check must verify
 * access and check for a relevant current pass or pending projection under those locks.
 * The caller records the event for a newly inserted grant in this same transaction.
 */
export async function grantAssessmentAttempt(
  tx: Tx,
  input: GrantInput,
  checkTarget: (tx: Tx) => Promise<TargetRefusal | null>,
): Promise<GrantOutcome & { created?: true }> {
  assertTransaction(tx);
  const { expertId, actorId, assessmentId, requestId, inputHash, reason } = input;
  if (
    ![expertId, actorId, assessmentId, requestId].every(
      (id) => typeof id === 'string' && uuidPattern.test(id),
    ) ||
    typeof inputHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(inputHash) ||
    typeof reason !== 'string' ||
    reason.includes('\0') ||
    [...reason.trim()].length < 10 ||
    [...reason].length > 1_000
  ) {
    return { status: 'refused', reason: 'invalid_input' };
  }

  const [settings] = await tx.execute<{ isolation: string }>(
    sql`SELECT current_setting('transaction_isolation') AS isolation`,
  );
  if (settings?.isolation !== 'read committed' && settings?.isolation !== 'read uncommitted') {
    throw new Error('Attempt grants require READ COMMITTED');
  }

  const people = new Map<
    string,
    Pick<typeof users.$inferSelect, 'role' | 'status' | 'anonymizedAt'>
  >();
  const expertKey = expertId.toLowerCase();
  const actorKey = actorId.toLowerCase();
  for (const id of [...new Set([expertKey, actorKey])].sort()) {
    const [user] = await tx
      .select({ role: users.role, status: users.status, anonymizedAt: users.anonymizedAt })
      .from(users)
      .where(eq(users.id, id))
      .for(id === expertKey ? 'no key update' : 'share');
    if (user !== undefined) people.set(id, user);
  }
  const actor = people.get(actorKey);
  if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
    return { status: 'refused', reason: 'wrong_role' };
  }
  const expert = people.get(expertKey);
  if (expert?.role !== 'expert') return { status: 'refused', reason: 'not_found' };
  if (expert.status !== 'active' || expert.anonymizedAt !== null) {
    return { status: 'refused', reason: 'account_blocked' };
  }

  const [existing] = await tx
    .select({
      id: assessmentAttemptGrants.id,
      assessmentId: assessmentAttemptGrants.assessmentId,
      actorId: assessmentAttemptGrants.actorId,
      inputHash: assessmentAttemptGrants.inputHash,
      reason: assessmentAttemptGrants.reason,
    })
    .from(assessmentAttemptGrants)
    .where(
      and(
        eq(assessmentAttemptGrants.expertId, expertId),
        eq(assessmentAttemptGrants.requestId, requestId),
      ),
    );
  if (existing !== undefined) {
    return existing.assessmentId === assessmentId.toLowerCase() &&
      existing.actorId === actorKey &&
      existing.inputHash === inputHash &&
      existing.reason === reason
      ? { status: 'granted', grantId: existing.id, remaining: 1 }
      : { status: 'refused', reason: 'request_id_reused' };
  }

  const refused = await checkTarget(tx);
  if (refused !== null) return { status: 'refused', reason: refused };
  const version = await readLatestAssessmentVersionQuota(tx, expertId, assessmentId);
  if (version === null) return { status: 'refused', reason: 'assessment_not_published' };
  const [open] = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .where(
      and(
        eq(assessmentAttempts.expertId, expertId),
        eq(assessmentAttempts.assessmentId, assessmentId),
        inArray(assessmentAttempts.status, ['in_progress', 'submitted']),
      ),
    )
    .limit(1);
  if (open !== undefined) return { status: 'refused', reason: 'attempt_open' };
  if (version.remaining !== 0) return { status: 'refused', reason: 'attempts_available' };

  if (version.used === null || version.grantCount === null)
    throw new Error('Attempt quota is unavailable');
  if (version.grantCount >= grantCap) return { status: 'refused', reason: 'grant_limit_reached' };

  const [grant] = await tx
    .insert(assessmentAttemptGrants)
    .values({
      expertId,
      actorId,
      assessmentId,
      requestId,
      inputHash,
      reason,
      quotaFloor: version.used + 1,
    })
    .returning({ id: assessmentAttemptGrants.id });
  if (grant === undefined) throw new Error('Attempt grant was not saved');
  return { status: 'granted', grantId: grant.id, remaining: 1, created: true };
}
