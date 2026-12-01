import { newId, outboxMessages, type Tx } from '@aptura/db';
import { jobFingerprint } from '@aptura/ports';
import { eq, sql } from 'drizzle-orm';
import { InvalidPayloadError, parsePayload } from '../registry/fields.js';
import { currentRequestId } from '../request-context.js';
import { jobRegistry, type JobDefinitions } from '../../registry.js';
import { hashKey } from './dedupe-store.js';

export type RegisteredJob = keyof JobDefinitions & string;

export type JobInput<Name extends RegisteredJob> = NonNullable<JobDefinitions[Name]['input']>;
export type JobPayload<Name extends RegisteredJob> = NonNullable<JobDefinitions[Name]['output']>;

const MAX_DELAY_SECONDS = 30 * 24 * 60 * 60;

export interface EnqueueInTxOptions {
  /** Do not run the job before this many seconds from now. At most 30 days. */
  delaySeconds?: number;
  /** A globally unique mutation key. An exact retry returns its existing job. */
  dedupeKey?: string;
}

/**
 * Queues a background job in the caller's transaction: it is sent if and only
 * if the transaction commits. Always queue jobs this way, never with
 * `ports.queue.enqueue`, which can lose the job or send it for a change that
 * was rolled back.
 *
 * Returns the stable job id. A conflicting reuse aborts the transaction.
 */
export async function enqueueInTx<Name extends RegisteredJob>(
  tx: Tx,
  name: Name,
  payload: JobInput<Name>,
  options: EnqueueInTxOptions = {},
): Promise<string> {
  const definition = jobRegistry.get(name);
  if (definition === undefined) throw new InvalidPayloadError('job is not registered');
  const parsed = parsePayload(name, definition.schema, payload);
  const delay = options.delaySeconds ?? 0;
  if (!Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_SECONDS) {
    throw new InvalidPayloadError(
      `${name}: delaySeconds must be a whole number from 0 to ${MAX_DELAY_SECONDS}`,
    );
  }

  const key = options.dedupeKey;
  if (key !== undefined && (typeof key !== 'string' || key.length === 0 || key.length > 256)) {
    throw new InvalidPayloadError('invalid job key');
  }
  const mutationKeyHash = key === undefined ? null : hashKey(key);
  const fingerprint = jobFingerprint(name, parsed, delay);
  const availableAt = sql`now() + make_interval(secs => ${delay})`;
  const id = newId();
  const [inserted] = await tx
    .insert(outboxMessages)
    .values({
      id,
      jobName: name,
      payload: parsed,
      requestId: currentRequestId() ?? null,
      nextAttemptAt: availableAt,
      availableAt,
      mutationKeyHash,
      fingerprint,
    })
    .onConflictDoNothing({ target: outboxMessages.mutationKeyHash })
    .returning({ id: outboxMessages.id });
  if (inserted !== undefined) return inserted.id;
  if (mutationKeyHash === null) throw new Error('outbox insert failed');
  const [existing] = await tx
    .select({ id: outboxMessages.id, fingerprint: outboxMessages.fingerprint })
    .from(outboxMessages)
    .where(eq(outboxMessages.mutationKeyHash, mutationKeyHash));
  if (existing?.fingerprint !== fingerprint) throw new InvalidPayloadError('conflicting job key');
  return existing.id;
}
