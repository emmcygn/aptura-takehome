import { createHash, randomUUID } from 'node:crypto';

/**
 * Job registry. Feature strands add their own jobs by declaration merging
 * (an `interface JobPayloads` augmentation of this module, as the queue
 * contract test does).
 */
export interface JobPayloads {
  'profile.parse': { expertId: string; fileId: string };
  'notification.dispatch': { eventId: string };
}

export type JobName = keyof JobPayloads;

export interface JobMeta {
  /** Identifies the job. The same for every send and delivery of one `jobId`. */
  jobId: string;
  /** Identifies the queue message. A job that was sent twice has two. */
  messageId: string;
  attempt: number;
}

export type JobHandlers = {
  [K in keyof JobPayloads]?: (p: JobPayloads[K], meta: JobMeta) => Promise<void>;
};

export interface EnqueueOptions {
  delaySeconds?: number;
  dedupeKey?: string;
  jobId?: string;
  signal?: AbortSignal;
}

export interface Queue {
  /**
   * With a `dedupeKey`, a second enqueue of the same key inside the dedupe
   * window is a no-op for an exact repeat and rejects conflicting data. Delivery is still at-least-once (SQS standard
   * queues), so HANDLERS MUST BE IDEMPOTENT: dedupe only cuts duplicate
   * enqueues, it cannot stop a redelivery of one message.
   *
   * `jobId` travels with the message and comes back as `meta.jobId`, so a
   * sender that may send one job twice (the outbox relay) lets handlers tell.
   * It defaults to the message id.
   */
  enqueue<K extends keyof JobPayloads>(
    name: K,
    payload: JobPayloads[K],
    opts?: EnqueueOptions,
  ): Promise<void>;
  /** Transport for registry-validated outbox envelopes. Uses no adapter dedupe. */
  sendEnvelope(job: JobEnvelope & { jobId: string }, signal: AbortSignal): Promise<void>;
  /**
   * Long-polls and runs the matching handler for each message. A handler that
   * throws leaves its message to be redelivered (and dead-lettered by the
   * queue's redrive policy). A message with no handler is logged and left
   * alone, so it follows the same path. Resolves after `signal` aborts and
   * in-flight handlers finish.
   */
  consume(handlers: JobHandlers, signal: AbortSignal): Promise<void>;
  /** Resolves if the queue exists and can be reached. Sends and receives nothing. */
  ping(): Promise<void>;
}

/**
 * Cross-process "have I seen this key" store backing `dedupeKey`. The API task
 * supplies a Postgres-backed one; in-process `MemoryDedupeStore` is the default
 * and only de-duplicates within a single process.
 *
 * `enqueue` runs claim, then send, then `release` if the send failed. A crash
 * between claim and send would still lose the job for the claim's TTL. This
 * store does not close that window: the caller's transactional outbox does
 * (the API enqueues from committed `events` rows and retries until it
 * succeeds, so a lost claim window only delays, never drops, the job).
 */
export interface DedupeStore {
  /** A claim token for a new send, false for an exact repeat. */
  claim(key: string, ttlSeconds: number, fingerprint: string): Promise<string | false>;
  /** Releases only the matching claim. */
  release(key: string, token: string): Promise<void>;
}

/** How long a `dedupeKey` claim lasts unless the adapter is told otherwise. */
export const DEFAULT_DEDUPE_TTL_SECONDS = 300;

/** SQS accepts a per-message delay of 0 to 900 whole seconds. */
export const MAX_DELAY_SECONDS = 900;

export class QueueError extends Error {
  constructor(
    readonly code: 'invalid_delay',
    message: string,
  ) {
    super(message);
    this.name = 'QueueError';
  }
}

/** Throws `QueueError` unless `delaySeconds` is an integer from 0 to 900 (or unset). */
export function assertValidDelay(delaySeconds: number | undefined): void {
  if (delaySeconds === undefined) return;
  if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > MAX_DELAY_SECONDS) {
    throw new QueueError(
      'invalid_delay',
      `delaySeconds must be an integer from 0 to ${MAX_DELAY_SECONDS}, got ${delaySeconds}`,
    );
  }
}

export class MemoryDedupeStore implements DedupeStore {
  private readonly claims = new Map<
    string,
    { expiresAt: number; token: string; fingerprint: string }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  async claim(key: string, ttlSeconds: number, fingerprint: string): Promise<string | false> {
    const now = this.now();
    for (const [key, claim] of this.claims) {
      if (claim.expiresAt <= now) this.claims.delete(key);
    }
    const current = this.claims.get(key);
    if (current !== undefined) {
      if (current.fingerprint !== fingerprint) throw new Error('conflicting job key');
      return false;
    }
    const token = randomUUID();
    this.claims.set(key, { expiresAt: now + ttlSeconds * 1000, token, fingerprint });
    return token;
  }

  async release(key: string, token: string): Promise<void> {
    if (this.claims.get(key)?.token === token) this.claims.delete(key);
  }
}

export function validJobId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  );
}

/** Hash the JSON wire values with object keys sorted recursively. */
export function jobFingerprint(name: string, payload: unknown, ...options: unknown[]): string {
  const json = JSON.stringify([name, payload, ...options], (_key, value: unknown): unknown => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
  return createHash('sha256').update(json).digest('hex');
}

/** The wire format of a queue message body. */
export interface JobEnvelope {
  /** Absent when the sender gave no `jobId`. */
  jobId?: string;
  name: string;
  payload: unknown;
}

export function encodeJob(name: string, payload: unknown, jobId?: string): string {
  if (jobId !== undefined && !validJobId(jobId)) throw new Error('invalid job id');
  return JSON.stringify({ jobId, name, payload } satisfies JobEnvelope);
}

export function decodeJob(body: string): JobEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'name' in parsed &&
      typeof parsed.name === 'string' &&
      'payload' in parsed
    ) {
      const jobId = 'jobId' in parsed ? parsed.jobId : undefined;
      if (jobId !== undefined && !validJobId(jobId)) return undefined;
      if (Object.keys(parsed).some((key) => !['jobId', 'name', 'payload'].includes(key)))
        return undefined;
      return { jobId, name: parsed.name, payload: parsed.payload };
    }
  } catch {
    // fall through
  }
  return undefined;
}

/** Looks up a handler by wire name; undefined if this worker does not handle it. */
export function findHandler(
  handlers: JobHandlers,
  name: string,
): ((payload: unknown, meta: JobMeta) => Promise<void>) | undefined {
  if (!Object.prototype.hasOwnProperty.call(handlers, name)) return undefined;
  const handler: unknown = handlers[name as JobName];
  if (typeof handler !== 'function') return undefined;
  // Payload shape was fixed by the typed `enqueue`; the wire format is untyped.
  return handler as (payload: unknown, meta: JobMeta) => Promise<void>;
}
