import {
  events,
  lockExpertForPersonalData,
  lockUserRows,
  notifications,
  type Tx,
} from '@aptura/db';
import { eq } from 'drizzle-orm';

/**
 * Save one event notification for each live recipient. Call this at the
 * start of a transaction with a committed event and the complete recipient
 * list. Rule selection and email delivery belong to the notification module.
 */
export async function writeNotifications(
  tx: Tx,
  eventId: string,
  recipientIds: readonly string[],
  content: Pick<typeof notifications.$inferInsert, 'channel' | 'title' | 'body' | 'data' | 'type'>,
): Promise<void> {
  const recipients = await lockUserRows(tx, recipientIds, []);
  const deliverTo = [...recipients.values()].filter(({ anonymizedAt }) => anonymizedAt === null);
  if (deliverTo.length === 0) return;
  for (const { id, role } of deliverTo) {
    if (role === 'expert') await lockExpertForPersonalData(tx, id);
  }
  const [event] = await tx
    .select({ id: events.id })
    .from(events)
    .where(eq(events.id, eventId))
    .for('key share');
  if (event === undefined) throw new Error('Notification event is missing.');
  await tx
    .insert(notifications)
    .values(deliverTo.map(({ id }) => ({ ...content, eventId, recipientUserId: id })))
    .onConflictDoNothing({
      target: [notifications.eventId, notifications.recipientUserId, notifications.channel],
    });
}
