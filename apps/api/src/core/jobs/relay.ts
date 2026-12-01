import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { outboxMessages, type Db } from '@aptura/db';
import type { Queue } from '@aptura/ports';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { errorLabel } from '../errors/describe-error.js';
import { withWorkerDeadline, WorkerDeadlineError } from './worker-deadline.js';
import { validateSavedJob } from './recovery.js';
import type { AppLogger } from '../logger.js';

/*
 * Sends outbox rows to the queue. Any number of relays can run together.
 *
 *   claim (one statement) -> send (no transaction open) -> settle (one statement)
 *
 * A crash before the send leaves the row claimed until its lease ends, then it
 * is claimed again. A crash after the send does the same, so the job is sent
 * twice, with the same job id, and `applyOnce` drops the second one. Nothing
 * here gives up on a row or deletes an unsent one.
 *
 * Sends deliberately use no `dedupeKey`. A claimed key would survive a crash
 * between claim and send, and the retry would be taken for a duplicate: the
 * row would be marked sent although nothing was.
 */

const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 5 * 60_000;
/** From this many attempts on, failures are logged as errors. */
const STUCK_AFTER_ATTEMPTS = 5;
const MAX_BATCH = 10;
const RELAY_DEADLINE_MS = 25_000;
const MONITOR_DEADLINE_MS = 10_000;

export interface ClaimedMessage {
  id: string;
  jobName: string;
  payload: unknown;
  attempts: number;
  leaseToken: string;
}

/** Claims due rows for `leaseMs`, skipping rows another relay is claiming. */
export async function claimDue(
  db: Db,
  options: { limit: number; leaseMs: number },
): Promise<ClaimedMessage[]> {
  const leaseToken = randomUUID();
  // MATERIALIZED: run the locking subquery exactly once, so LIMIT holds.
  const rows = await db.execute<{
    id: string;
    job_name: string;
    payload: unknown;
    attempts: number;
  }>(sql`
    WITH due AS MATERIALIZED (
      SELECT id FROM outbox_messages
      WHERE sent_at IS NULL AND completed_at IS NULL AND quarantined_at IS NULL AND next_attempt_at <= now()
      ORDER BY next_attempt_at, id
      LIMIT ${options.limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE outbox_messages AS message
    SET lease_token = ${leaseToken}::uuid,
        next_attempt_at = now() + make_interval(secs => ${options.leaseMs / 1000}),
        attempts = message.attempts + 1
    FROM due
    WHERE message.id = due.id
    RETURNING message.id, message.job_name, message.payload, message.attempts
  `);
  return rows.map((row) => ({
    id: row.id,
    jobName: row.job_name,
    payload: row.payload,
    attempts: row.attempts,
    leaseToken,
  }));
}

/** Only the holder of the latest claim matches. */
const stillHeld = (message: ClaimedMessage) =>
  and(
    eq(outboxMessages.id, message.id),
    eq(outboxMessages.leaseToken, message.leaseToken),
    isNull(outboxMessages.sentAt),
  );

/** False if the lease ran out and another relay has the row now. */
export async function markSent(db: Db, message: ClaimedMessage): Promise<boolean> {
  const updated = await db
    .update(outboxMessages)
    .set({ sentAt: sql`now()`, leaseToken: null, lastError: null })
    .where(stillHeld(message))
    .returning({ id: outboxMessages.id });
  return updated.length > 0;
}

/** Makes the row due again after `retryMs`. False if another relay has it now. */
export async function markFailed(
  db: Db,
  message: ClaimedMessage,
  lastError: string,
  retryMs: number,
): Promise<boolean> {
  const updated = await db
    .update(outboxMessages)
    .set({
      nextAttemptAt: sql`now() + make_interval(secs => ${retryMs / 1000})`,
      leaseToken: null,
      lastError,
    })
    .where(stillHeld(message))
    .returning({ id: outboxMessages.id });
  return updated.length > 0;
}

/** Doubles from 1 second to 5 minutes; the random part spreads retries out. */
function retryDelayMs(attempts: number): number {
  const full = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(attempts - 1, 20));
  return full * (0.75 + Math.random() * 0.25);
}

export interface RelayDeps {
  db: Db;
  queue: Pick<Queue, 'sendEnvelope'>;
  log: AppLogger;
  batchSize?: number;
  /** Must be well above `sendTimeoutMs`, or slow sends are sent twice. */
  leaseMs?: number;
  sendTimeoutMs?: number;
  pollIntervalMs?: number;
  deadlineMs?: number;
}

/** Claims and sends one batch. */
export async function relayOnce(
  deps: RelayDeps,
  signal?: AbortSignal,
  deadline?: AbortSignal,
): Promise<{ claimed: number; sent: number }> {
  const messages = await claimDue(deps.db, {
    limit: Math.min(deps.batchSize ?? MAX_BATCH, MAX_BATCH),
    leaseMs: deps.leaseMs ?? 30_000,
  });
  deadline?.throwIfAborted();
  const results = await Promise.allSettled(
    messages.map((message) => relayMessage(deps, message, signal, deadline)),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  return {
    claimed: messages.length,
    sent: results.filter((result) => result.status === 'fulfilled' && result.value).length,
  };
}

async function relayMessage(
  deps: RelayDeps,
  message: ClaimedMessage,
  shutdown?: AbortSignal,
  hardDeadline?: AbortSignal,
): Promise<boolean> {
  let payload: Record<string, unknown>;
  try {
    payload = validateSavedJob(message.jobName, message.payload);
  } catch {
    const quarantined = await deps.db
      .update(outboxMessages)
      .set({ quarantinedAt: sql`now()`, leaseToken: null, lastError: 'InvalidPayloadError' })
      .where(stillHeld(message))
      .returning({ id: outboxMessages.id });
    if (quarantined.length > 0) deps.log.error('outbox: invalid or retired job quarantined');
    return false;
  }
  const deadline = AbortSignal.timeout(deps.sendTimeoutMs ?? 10_000);
  const signal = AbortSignal.any(
    [deadline, shutdown, hardDeadline].filter((value) => value !== undefined),
  );
  try {
    await deps.queue.sendEnvelope({ name: message.jobName, payload, jobId: message.id }, signal);
  } catch (error) {
    hardDeadline?.throwIfAborted();
    const retryMs = retryDelayMs(message.attempts);
    await markFailed(deps.db, message, errorLabel(error), retryMs);
    const level = message.attempts >= STUCK_AFTER_ATTEMPTS ? 'error' : 'warn';
    deps.log[level](
      { err: error, jobId: message.id, job: message.jobName, attempts: message.attempts, retryMs },
      'outbox: send failed; will retry',
    );
    return false;
  }
  hardDeadline?.throwIfAborted();
  if (!(await markSent(deps.db, message))) {
    deps.log.warn(
      { jobId: message.id, job: message.jobName },
      'outbox: the lease ran out while sending; the job may be sent twice',
    );
  }
  return true;
}

/** Runs until `signal` aborts, and finishes the batch it is sending. */
export async function runRelay(deps: RelayDeps, signal: AbortSignal): Promise<void> {
  const pollIntervalMs = deps.pollIntervalMs ?? 500;
  while (!signal.aborted) {
    let pauseMs = pollIntervalMs;
    try {
      const result = await withWorkerDeadline(deps.deadlineMs ?? RELAY_DEADLINE_MS, (deadline) =>
        relayOnce(deps, signal, deadline),
      );
      if (result.claimed > 0) pauseMs = 0;
    } catch (error) {
      if (error instanceof WorkerDeadlineError) throw error;
      // The database is unavailable. Claimed rows come back when their lease ends.
      deps.log.error({ err: error }, 'outbox: relay failed; will retry');
      pauseMs = Math.max(pollIntervalMs, 1_000);
    }
    if (pauseMs > 0) await sleep(pauseMs, undefined, { signal }).catch(() => undefined);
  }
}

/** Samples independently of relay throughput, using the original due time. */
export async function monitorOutbox(
  deps: Pick<RelayDeps, 'db' | 'log' | 'deadlineMs'>,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const [state] = await withWorkerDeadline(deps.deadlineMs ?? MONITOR_DEADLINE_MS, () =>
        deps.db.execute<{
          oldest_unsent_seconds: string;
          quarantined_count: string;
          expired_sent_count: string;
        }>(sql`
          SELECT
            coalesce(extract(epoch FROM now() - (
              SELECT min(available_at) FROM outbox_messages
              WHERE sent_at IS NULL AND completed_at IS NULL AND quarantined_at IS NULL
                AND available_at <= now()
            )), 0) AS oldest_unsent_seconds,
            (SELECT count(*) FROM outbox_messages
              WHERE quarantined_at IS NOT NULL AND completed_at IS NULL) AS quarantined_count,
            (SELECT count(*) FROM outbox_messages
              WHERE sent_at <= now() - interval '14 days' AND completed_at IS NULL
                AND quarantined_at IS NULL) AS expired_sent_count
        `),
      );
      if (state === undefined) throw new Error('outbox state missing');
      deps.log.info(
        {
          heartbeat: 1,
          oldestUnsentSeconds: Number(state.oldest_unsent_seconds),
          quarantinedCount: Number(state.quarantined_count),
          expiredSentCount: Number(state.expired_sent_count),
        },
        'outbox: state sampled',
      );
    } catch (error) {
      if (error instanceof WorkerDeadlineError) throw error;
      deps.log.error({ err: error }, 'outbox: age check failed');
    }
    await sleep(60_000, undefined, { signal }).catch(() => undefined);
  }
}
