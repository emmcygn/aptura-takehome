import { outboxMessages, type Db } from '@aptura/db';
import { validJobId } from '@aptura/ports';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { jobRegistry } from '../../registry.js';
import { InvalidPayloadError, parsePayload } from '../registry/fields.js';
import { retryableTransaction } from '../transaction.js';

export function validateSavedJob(name: string, payload: unknown): Record<string, unknown> {
  const definition = jobRegistry.get(name);
  if (definition === undefined) throw new InvalidPayloadError('unregistered saved job');
  return parsePayload(name, definition.schema, payload);
}

/** Lists only operational metadata. Delayed work joins the list when due. */
export async function listRecoverableJobs(db: Db, after?: string) {
  if (after !== undefined && !validJobId(after)) throw new InvalidPayloadError('invalid job id');
  return db.execute<{ id: string; state: string }>(sql`
    SELECT id, CASE
      WHEN quarantined_at IS NOT NULL THEN 'quarantined'
      WHEN sent_at IS NOT NULL THEN 'sent_unresolved'
      ELSE 'unsent'
    END AS state
    FROM outbox_messages
    WHERE completed_at IS NULL AND available_at <= now()
    ${after === undefined ? sql`` : sql`AND id > ${after}::uuid`}
    ORDER BY id LIMIT 100
  `);
}

export async function replayJob(db: Db, id: string): Promise<boolean> {
  if (!validJobId(id)) throw new InvalidPayloadError('invalid job id');
  return retryableTransaction(db, async (tx) => {
    const [job] = await tx
      .select()
      .from(outboxMessages)
      .where(
        and(
          eq(outboxMessages.id, id),
          isNull(outboxMessages.completedAt),
          sql`${outboxMessages.availableAt} <= now()`,
          sql`(${outboxMessages.leaseToken} IS NULL OR ${outboxMessages.nextAttemptAt} <= now())`,
        ),
      )
      .for('update');
    if (job === undefined) return false;
    validateSavedJob(job.jobName, job.payload);
    await tx
      .update(outboxMessages)
      .set({
        sentAt: null,
        quarantinedAt: null,
        lastError: null,
        leaseToken: null,
        availableAt: sql`now()`,
        nextAttemptAt: sql`now()`,
      })
      .where(eq(outboxMessages.id, job.id));
    return true;
  });
}
