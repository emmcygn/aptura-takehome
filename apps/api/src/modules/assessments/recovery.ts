import {
  applicationSteps,
  assessmentAttemptCutoffSql,
  assessmentAttemptDelivery,
  assessmentAttempts,
  assessmentClock,
  assessmentRecoveryProgress,
  assessments,
  jobSteps,
  RecoveryLeaseLostError,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import type { AssessmentAccess } from '../../contracts/attempts.js';
import type { RecoveryHook } from '../../core/hooks.js';
import { recoveryPassFence, type RecoveryFence } from '../../core/recovery/fence.js';
import { isTemporaryConflict } from '../../core/transaction.js';
import { closeIfDue, lockAttempt, tryMarking } from './lifecycle.js';
import { isQuizAttempt } from './rows.js';

export const ATTEMPT_RECOVERY_SCHEDULE = {
  name: 'assessments.recover_attempts',
  intervalMs: 60_000,
  batchSize: 100,
};
const { name } = ATTEMPT_RECOVERY_SCHEDULE;

const MAX_TRIES = 3;

/**
 * Attempts this module delivered whose cutoff passed, or whose marking has
 * waited longer than its job should take. It never finds an erased expert, so
 * their attempts can't be retried forever. Sample records have no delivery row.
 */
function findDue(db: Db, after: string | null, limit: number) {
  return db
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .innerJoin(
      assessmentAttemptDelivery,
      eq(assessmentAttemptDelivery.attemptId, assessmentAttempts.id),
    )
    .innerJoin(users, eq(users.id, assessmentAttempts.expertId))
    .innerJoin(assessments, eq(assessments.id, assessmentAttempts.assessmentId))
    .innerJoin(applicationSteps, eq(applicationSteps.id, assessmentAttempts.applicationStepId))
    .innerJoin(jobSteps, eq(jobSteps.id, applicationSteps.jobStepId))
    .where(
      and(
        isQuizAttempt,
        after === null ? undefined : gt(assessmentAttempts.id, after),
        or(
          and(
            eq(assessmentAttempts.status, 'in_progress'),
            sql`${assessmentAttemptCutoffSql(assessmentAttempts.dueAt)} <= clock_timestamp()`,
          ),
          and(
            eq(assessmentAttempts.status, 'submitted'),
            eq(assessmentAttempts.awaiting, 'system'),
            sql`${assessmentAttempts.endedAt} <= clock_timestamp() - interval '1 minute'`,
          ),
        ),
      ),
    )
    .orderBy(asc(assessmentAttempts.id))
    .limit(limit);
}

/** Last in the lock order, so it goes after every other write in its transaction. */
async function savePosition(tx: Tx, lastAttemptId: string | null): Promise<void> {
  await tx.insert(assessmentRecoveryProgress).values({ name, lastAttemptId }).onConflictDoUpdate({
    target: assessmentRecoveryProgress.name,
    set: { lastAttemptId },
  });
}

/** Locks one attempt and checks everything again, including whether the expert was erased. */
async function recoverOne(tx: Tx, access: AssessmentAccess, attemptId: string): Promise<void> {
  const row = await lockAttempt(tx, { attemptId });
  if (row !== null) {
    await closeIfDue(tx, access, row, await assessmentClock(tx));
    const { delivery } = row;
    if (delivery !== null) {
      await tryMarking(tx, row, {
        generation: delivery.markGeneration,
        tryNumber: delivery.markTries + 1,
      });
    }
  }
  await savePosition(tx, attemptId);
}

/** Each try is its own fenced transaction. Only a database conflict is tried again. */
async function writeWithRetry(fence: RecoveryFence, work: (tx: Tx) => Promise<void>) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fence.write(work);
    } catch (error) {
      if (attempt >= MAX_TRIES || !isTemporaryConflict(error)) throw error;
    }
  }
}

/**
 * Finishes work the worker lost. Each attempt has its own transaction, and the
 * saved position moves past one that fails, so it can't stop the others. It is
 * tried again after the rest.
 */
export function recoverAttempts(access: AssessmentAccess): RecoveryHook['run'] {
  return async ({ db, limit, signal }) => {
    const fence = recoveryPassFence(signal);
    const [saved] = await db
      .select({ lastAttemptId: assessmentRecoveryProgress.lastAttemptId })
      .from(assessmentRecoveryProgress)
      .where(eq(assessmentRecoveryProgress.name, name));
    const due = await findDue(db, saved?.lastAttemptId ?? null, limit);
    let failed = 0;
    for (const { id } of due) {
      signal.throwIfAborted();
      try {
        await writeWithRetry(fence, (tx) => recoverOne(tx, access, id));
      } catch (error) {
        if (signal.aborted || error instanceof RecoveryLeaseLostError) throw error;
        failed += 1;
        await writeWithRetry(fence, (tx) => savePosition(tx, id));
      }
    }
    if (due.length < limit && (due.length > 0 || saved?.lastAttemptId != null)) {
      await writeWithRetry(fence, (tx) => savePosition(tx, null));
    }
    // A fixed message: the original errors could hold private data.
    if (failed > 0) throw new Error('Some quiz attempts could not be recovered');
  };
}
