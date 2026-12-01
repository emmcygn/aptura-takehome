import { events, type Db, type Event, type Tx } from '@aptura/db';
import { FILE_KINDS } from '@aptura/db/enums';
import { and, eq } from 'drizzle-orm';
import { eventRegistry, type EventDefinitions } from '../../registry.js';
import { f, InvalidPayloadError, parsePayload, payloadSchema } from '../registry/fields.js';
import type { EventType } from './record-event.js';

const legacyKindView = payloadSchema('legacy file.viewed', { kind: f.enum(FILE_KINDS) });
const legacyPurposeView = payloadSchema('legacy file.viewed', {
  fileId: f.id(),
  purpose: f.enum(FILE_KINDS),
});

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
    throw new InvalidPayloadError('event not found');
  }
  let stored: unknown = event.payload;
  if (type === 'file.viewed') {
    // Historical audit rows are append-only. Normalize their original shape on read.
    const legacy = legacyPurposeView.safeParse(stored);
    if (
      (event.actorRole === 'expert' || event.actorRole === 'ops') &&
      (legacyKindView.safeParse(stored).success ||
        (legacy.success && legacy.data.fileId === event.subjectId))
    ) {
      stored = {
        fileId: event.subjectId,
        purpose: event.actorRole === 'expert' ? 'self_service' : 'document_review',
      };
    }
  }
  const payload = parsePayload(type, definition.schema, stored);
  return { ...event, payload: payload as StoredPayload<Type> };
}
