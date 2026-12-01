import { events, newId, type Tx, type UserRole } from '@aptura/db';
import { enqueueInTx } from '../jobs/outbox.js';
import { InvalidPayloadError, parsePayload } from '../registry/fields.js';
import { currentRequestId } from '../request-context.js';
import { eventRegistry, type EventDefinitions } from '../../registry.js';

export type EventType = keyof EventDefinitions & string;

type PayloadOf<Type extends EventType> = NonNullable<EventDefinitions[Type]['input']>;

/** `payload` may be left out when the event has no required fields. */
type PayloadArgument<Payload> =
  Record<never, never> extends Payload ? { payload?: Payload } : { payload: Payload };

export type EventInput<Type extends EventType> = {
  /** Who did it; null means the system. */
  actor: { id: string; role: UserRole } | null;
  type: Type;
  subjectType: EventDefinitions[Type]['subjectType'];
  subjectId: string;
  /** The expert whose timeline this belongs on. */
  expertId?: string;
} & PayloadArgument<PayloadOf<Type>>;

/**
 * Records an event in the caller's transaction and queues its
 * `notification.dispatch` job in the same one, so the state change, the event
 * and the job are all saved or none are. Returns the event id.
 *
 * The type must be registered (in a module's `events.ts`) and the payload must
 * match. Both are checked before anything is written.
 */
export async function recordEvent<Type extends EventType>(
  tx: Tx,
  event: EventInput<Type>,
): Promise<string> {
  const definition = eventRegistry.get(event.type);
  if (definition === undefined) {
    throw new InvalidPayloadError(`event type "${event.type}" is not registered`);
  }
  if (definition.subjectType !== event.subjectType) {
    throw new InvalidPayloadError(
      `${event.type}: the subject type must be "${definition.subjectType}"`,
    );
  }
  const payload = parsePayload(event.type, definition.schema, event.payload);

  const id = newId();
  await tx.insert(events).values({
    id,
    actorUserId: event.actor?.id ?? null,
    actorRole: event.actor?.role ?? 'system',
    type: event.type,
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    expertId: event.expertId ?? null,
    payload,
    requestId: currentRequestId() ?? null,
  });
  await enqueueInTx(tx, 'notification.dispatch', { eventId: id });
  return id;
}
