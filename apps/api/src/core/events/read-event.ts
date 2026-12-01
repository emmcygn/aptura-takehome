import { events, type Db, type Event, type Tx } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { eventRegistry, type EventDefinitions } from '../../registry.js';
import { InvalidPayloadError, parsePayload } from '../registry/fields.js';
import type { EventType } from './record-event.js';

type StoredPayload<Type extends EventType> = NonNullable<EventDefinitions[Type]['output']>;

/** Loads an event of a known type with its payload checked and typed. */
export async function readEvent<Type extends EventType>(
  db: Db | Tx,
  eventId: string,
  type: Type,
): Promise<Omit<Event, 'payload'> & { payload: StoredPayload<Type> }> {
  const definition = eventRegistry.get(type);
  const [event] = await db
    .select()
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.type, type)));
  if (definition === undefined || event === undefined) {
    throw new InvalidPayloadError(`there is no ${type} event with id ${eventId}`);
  }
  const payload = parsePayload(type, definition.schema, event.payload);
  return { ...event, payload: payload as StoredPayload<Type> };
}
