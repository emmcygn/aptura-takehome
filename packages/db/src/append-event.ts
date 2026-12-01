import type { SQL } from 'drizzle-orm';
import type { Tx } from './client.js';
import { events } from './schema/events.js';

/** Storage primitive. Live API code must go through its registered event writer. */
export async function appendEventRow(
  tx: Tx,
  event: Omit<typeof events.$inferInsert, 'occurredAt'> & { occurredAt?: Date | SQL },
): Promise<void> {
  await tx.insert(events).values(event);
}
