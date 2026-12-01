import { applicationSteps, assessmentAttempts, type Tx } from '@aptura/db';
import { and, desc, eq } from 'drizzle-orm';

/** An in-progress step records the sitting's start clock without a result source. */
export async function readPreviousSittingId(tx: Tx, stepId: string): Promise<string | null> {
  const [sitting] = await tx
    .select({ id: assessmentAttempts.id })
    .from(assessmentAttempts)
    .innerJoin(applicationSteps, eq(applicationSteps.id, assessmentAttempts.applicationStepId))
    .where(
      and(
        eq(applicationSteps.id, stepId),
        eq(assessmentAttempts.startedAt, applicationSteps.startedAt),
      ),
    )
    .orderBy(desc(assessmentAttempts.attemptNumber))
    .limit(1);
  return sitting?.id ?? null;
}
