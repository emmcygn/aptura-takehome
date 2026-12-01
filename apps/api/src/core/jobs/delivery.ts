import { outboxMessages, processedJobs, type Db } from '@aptura/db';
import { jobFingerprint, validJobId } from '@aptura/ports';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { InvalidPayloadError } from '../registry/fields.js';
import { retryableTransaction } from '../transaction.js';

const DELIVERY = '@delivery';
const OBSOLETE = '@obsolete';

/** Bind a wire ID across handler names before applying any effects. */
export function checkDelivery(
  db: Db,
  jobId: string,
  name: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (!validJobId(jobId)) throw new InvalidPayloadError('invalid job id');
  const fingerprint = jobFingerprint(name, payload);
  return retryableTransaction(db, async (tx) => {
    const [saved] = await tx.select().from(outboxMessages).where(eq(outboxMessages.id, jobId));
    if (saved !== undefined && jobFingerprint(saved.jobName, saved.payload) !== fingerprint) {
      throw new InvalidPayloadError('conflicting job identity');
    }
    if (saved?.completedAt != null) return false;
    const [receipt] = await tx
      .insert(processedJobs)
      .values({ jobId, effect: DELIVERY, fingerprint })
      .onConflictDoNothing()
      .returning({ jobId: processedJobs.jobId });
    if (receipt !== undefined) return true;
    const [prior] = await tx
      .select({ fingerprint: processedJobs.fingerprint })
      .from(processedJobs)
      .where(and(eq(processedJobs.jobId, jobId), eq(processedJobs.effect, DELIVERY)));
    if (prior?.fingerprint !== fingerprint)
      throw new InvalidPayloadError('conflicting job identity');
    const [obsolete] = await tx
      .select({ id: processedJobs.jobId })
      .from(processedJobs)
      .where(and(eq(processedJobs.jobId, jobId), eq(processedJobs.effect, OBSOLETE)));
    return obsolete === undefined;
  });
}

/** Persist terminal erasure for direct deliveries as well as outbox deliveries. */
export function finishObsoleteDelivery(db: Db, id: string): Promise<void> {
  return retryableTransaction(db, async (tx) => {
    await tx.insert(processedJobs).values({ jobId: id, effect: OBSOLETE }).onConflictDoNothing();
    await tx
      .update(outboxMessages)
      .set({ completedAt: sql`now()` })
      .where(and(eq(outboxMessages.id, id), isNull(outboxMessages.completedAt)));
  });
}

export async function finishDelivery(db: Db, id: string): Promise<void> {
  await db
    .update(outboxMessages)
    .set({ completedAt: sql`now()` })
    .where(and(eq(outboxMessages.id, id), isNull(outboxMessages.completedAt)));
}
