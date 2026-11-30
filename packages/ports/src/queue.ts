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

export type JobHandlers = {
  [K in keyof JobPayloads]?: (
    p: JobPayloads[K],
    meta: { messageId: string; attempt: number },
  ) => Promise<void>;
};

export interface Queue {
  /**
   * With a `dedupeKey`, a second enqueue of the same key inside the dedupe
   * window is a silent no-op. Delivery is still at-least-once (SQS standard
   * queues), so HANDLERS MUST BE IDEMPOTENT: dedupe only cuts duplicate
   * enqueues, it cannot stop a redelivery of one message.
   */
  enqueue<K extends keyof JobPayloads>(
    name: K,
    payload: JobPayloads[K],
    opts?: { delaySeconds?: number; dedupeKey?: string },
  ): Promise<void>;
  /**
   * Long-polls and runs the matching handler for each message. A handler that
   * throws leaves its message to be redelivered (and dead-lettered by the
   * queue's redrive policy). A message with no handler is logged and left
   * alone, so it follows the same path. Resolves after `signal` aborts and
   * in-flight handlers finish.
   */
  consume(handlers: JobHandlers, signal: AbortSignal): Promise<void>;
}

/**
 * Cross-process "have I seen this key" store backing `dedupeKey`. The API task
 * supplies a Postgres-backed one; in-process `MemoryDedupeStore` is the default
 * and only de-duplicates within a single process.
 */
export interface DedupeStore {
  /** True if this call claimed the key; false if it was already claimed. */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  /** Frees a claim, used when the send that followed it failed. */
  release?(key: string): Promise<void>;
}

export const DEDUPE_TTL_SECONDS = 24 * 60 * 60;

export class MemoryDedupeStore implements DedupeStore {
  private readonly claims = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  claim(key: string, ttlSeconds: number): Promise<boolean> {
    const now = this.now();
    const expiresAt = this.claims.get(key);
    if (expiresAt !== undefined && expiresAt > now) return Promise.resolve(false);
    this.claims.set(key, now + ttlSeconds * 1000);
    return Promise.resolve(true);
  }

  release(key: string): Promise<void> {
    this.claims.delete(key);
    return Promise.resolve();
  }
}

/** The wire format of a queue message body. */
export interface JobEnvelope {
  name: string;
  payload: unknown;
}

export function encodeJob(name: string, payload: unknown): string {
  return JSON.stringify({ name, payload } satisfies JobEnvelope);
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
      return { name: parsed.name, payload: parsed.payload };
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
): ((payload: unknown, meta: { messageId: string; attempt: number }) => Promise<void>) | undefined {
  if (!Object.prototype.hasOwnProperty.call(handlers, name)) return undefined;
  const handler: unknown = handlers[name as JobName];
  if (typeof handler !== 'function') return undefined;
  // Payload shape was fixed by the typed `enqueue`; the wire format is untyped.
  return handler as (
    payload: unknown,
    meta: { messageId: string; attempt: number },
  ) => Promise<void>;
}
