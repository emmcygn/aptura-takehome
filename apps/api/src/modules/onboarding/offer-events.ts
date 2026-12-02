import { applications, offers, type OfferStatus, type Tx, type UserRole } from '@aptura/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const subjectType = 'offer';

/**
 * The saved offer holds the terms. Events never include pay. `offer.sent`
 * events seeded before this have pay and no `projectId`. Nothing reads its
 * payload, so there is no conversion. Before using `readEvent` for this type,
 * handle both payloads there.
 */
const definitions = defineEvents({
  'offer.sent': {
    subjectType,
    payload: { applicationId: f.id(), projectId: f.nullable(f.id()) },
  },
  'offer.accepted': { subjectType, payload: { applicationId: f.id() } },
  'offer.declined': { subjectType, payload: { applicationId: f.id() } },
  'offer.expired': { subjectType, payload: { applicationId: f.id() } },
  'offer.withdrawn': {
    subjectType,
    payload: {
      applicationId: f.id(),
      cause: f.enum(['ops', 'application_closed', 'terms_changed', 'expert_erased']),
    },
  },
});

/** The saved offer must be this expert's, have been sent, and already show what the event says. */
async function savedAs(
  tx: Tx,
  event: VerifiedEventSubject,
  actors: readonly (UserRole | null)[],
  expected: { applicationId: string; status: OfferStatus },
) {
  const role = event.actor?.role ?? null;
  if (event.expertId === undefined || !actors.includes(role)) return undefined;
  if (role === 'expert' && event.actor?.id !== event.expertId) return undefined;
  const [saved] = await tx
    .select({ projectId: offers.projectId, createdBy: offers.createdBy })
    .from(offers)
    .innerJoin(applications, eq(applications.id, offers.applicationId))
    .where(
      and(
        eq(offers.id, event.subjectId),
        eq(offers.applicationId, expected.applicationId),
        eq(offers.status, expected.status),
        isNotNull(offers.sentAt),
        eq(applications.expertId, event.expertId),
      ),
    );
  return saved;
}

/** Who can cause each change. Null is the system. */
export const offerEvents = withEventChecks(definitions, {
  'offer.sent': async (tx, event, { applicationId, projectId }) => {
    const saved = await savedAs(tx, event, ['ops'], { applicationId, status: 'sent' });
    return (
      saved !== undefined && saved.projectId === projectId && saved.createdBy === event.actor?.id
    );
  },
  'offer.accepted': async (tx, event, { applicationId }) =>
    (await savedAs(tx, event, ['expert'], { applicationId, status: 'accepted' })) !== undefined,
  'offer.declined': async (tx, event, { applicationId }) =>
    (await savedAs(tx, event, ['expert'], { applicationId, status: 'declined' })) !== undefined,
  'offer.expired': async (tx, event, { applicationId }) =>
    (await savedAs(tx, event, [null], { applicationId, status: 'expired' })) !== undefined,
  'offer.withdrawn': async (tx, event, { applicationId, cause }) => {
    const byOps = cause === 'ops' || cause === 'terms_changed';
    const actors = byOps ? (['ops'] as const) : (['expert', 'ops', null] as const);
    return (await savedAs(tx, event, actors, { applicationId, status: 'withdrawn' })) !== undefined;
  },
});
