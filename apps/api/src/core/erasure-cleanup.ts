import { newId, type Tx } from '@aptura/db';
import { z } from 'zod';
import { enqueueInTx, type JobInput, type RegisteredJob } from './jobs/outbox.js';
import { hashKey } from './jobs/dedupe-store.js';

type IdOnlyJob = {
  [Name in RegisteredJob]: JobInput<Name> extends Record<string, string>
    ? keyof JobInput<Name> extends never
      ? never
      : Name
    : never;
}[RegisteredJob];

export type EnqueueErasureCleanup = <Name extends IdOnlyJob>(
  name: Name,
  ids: JobInput<Name>,
) => void;

const idPayload = z.record(
  z.string().regex(/^(?:id|[a-z][a-zA-Z0-9]*Id)$/),
  z.uuid().refine((id) => id === id.toLowerCase()),
);

/** Only opaque IDs cross the outbox; handlers re-read records and recheck eligibility. */
export function erasureCleanupQueue(tx: Tx) {
  const runId = newId();
  const jobs: (() => Promise<string>)[] = [];
  let closed = false;
  const enqueue: EnqueueErasureCleanup = (name, ids) => {
    if (closed) throw new Error('Erasure cleanup registration is closed');
    const parsed = idPayload.safeParse(ids);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      throw new Error('Invalid erasure cleanup IDs');
    }
    // Clone the validated IDs so a hook cannot modify its submitted payload.
    const payload = { ...ids };
    const dedupeKey =
      'erasure:' + hashKey(JSON.stringify([runId, name, Object.entries(parsed.data).sort()]));
    jobs.push(() => enqueueInTx(tx, name, payload, { dedupeKey }));
  };
  return {
    enqueue,
    async flush() {
      closed = true;
      for (const job of jobs) await job();
    },
  };
}
