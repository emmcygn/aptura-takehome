import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { EventDefinition } from '../registry/define-events.js';
import {
  appendEventRow,
  ExpertErasedError,
  expertProfiles,
  lockUserRows,
  newId,
  users,
  type Tx,
  type UserRole,
} from '@aptura/db';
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

const envelope = z.strictObject({
  // Auth callers may provide an account projection. Only its id and role enter the writer.
  actor: z.object({ id: z.uuid(), role: z.enum(['expert', 'ops']) }).nullable(),
  type: z.string(),
  subjectType: z.string(),
  subjectId: z.uuid(),
  expertId: z.uuid().optional(),
  payload: z.unknown().optional(),
});

/** Use this with the module's own registry. A different registry cannot write its event. */
export async function recordModuleEvent<
  const Owned extends Readonly<Record<string, EventDefinition>>,
  Type extends keyof Owned & EventType,
>(tx: Tx, owned: Owned, event: EventInput<Type>): Promise<string> {
  if (owned[event.type] === undefined || owned[event.type] !== eventRegistry.get(event.type)) {
    throw new InvalidPayloadError('event is not owned by this module');
  }
  return recordEvent(tx, event);
}

/**
 * Records an event in the caller's transaction and queues its
 * `notification.dispatch` job in the same one, so the state change, the event
 * and the job are all saved or none are. Returns the event id.
 *
 * The type must be registered (in a module's `events.ts`) and the payload must
 * match. Both are checked before anything is written. A mutation caller must
 * prelock these users and the timeline profile along with its other parents
 * before touching rows that come later in the lock order.
 */
export async function recordEvent<Type extends EventType>(
  tx: Tx,
  event: EventInput<Type>,
): Promise<string> {
  const result = envelope.safeParse(event);
  if (!result.success) throw new InvalidPayloadError('invalid event envelope');
  const parsed = result.data;
  const definition = eventRegistry.get(parsed.type);
  if (definition === undefined) {
    throw new InvalidPayloadError('event type is not registered');
  }
  if (definition.subjectType !== event.subjectType) {
    throw new InvalidPayloadError(
      `${event.type}: the subject type must be "${definition.subjectType}"`,
    );
  }
  const payload = parsePayload(parsed.type, definition.schema, parsed.payload);
  const userIds = [parsed.actor?.id, parsed.expertId].filter((id) => id !== undefined);
  const locked = await lockUserRows(tx, [], userIds);
  for (const row of locked.values()) {
    const retainedContractAudit =
      parsed.type === 'file.viewed' &&
      parsed.actor?.role === 'ops' &&
      parsed.expertId === row.id &&
      parsed.actor.id !== row.id &&
      'purpose' in payload &&
      payload.purpose === 'contract_review';
    if (row.anonymizedAt !== null && !retainedContractAudit) throw new ExpertErasedError(row.id);
  }
  const [actor] =
    parsed.actor === null
      ? []
      : await tx
          .select({ id: users.id, role: users.role })
          .from(users)
          .where(eq(users.id, parsed.actor.id));
  if (parsed.actor !== null && actor?.role !== parsed.actor.role) {
    throw new InvalidPayloadError('invalid event actor');
  }
  if (parsed.expertId !== undefined) {
    const [expert] = await tx
      .select({ id: expertProfiles.userId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, parsed.expertId))
      .for('key share');
    if (expert === undefined) throw new InvalidPayloadError('invalid event expert');
  }
  if (
    definition.check === undefined ||
    !(await definition.check(tx, { ...parsed, actor: actor ?? null }, payload))
  ) {
    throw new InvalidPayloadError('invalid event subject or attribution');
  }

  const id = newId();
  await appendEventRow(tx, {
    id,
    actorUserId: actor?.id ?? null,
    actorRole: actor?.role ?? 'system',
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
