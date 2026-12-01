import type { Tx } from './client.js';
import { events } from './schema/events.js';

/** Storage primitive. Live API code must go through its registered event writer. */
export async function appendEventRow(tx: Tx, event: typeof events.$inferInsert): Promise<void> {
  await tx.insert(events).values(event);
}
