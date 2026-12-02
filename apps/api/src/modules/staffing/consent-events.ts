import { projectConsents, type ProjectConsentStatus, type Tx, type UserRole } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const subjectType = 'project_consent';

const definitions = defineEvents({
  'project_consent.given': {
    subjectType,
    payload: {
      projectId: f.id(),
      source: f.enum(['offer', 'invitation']),
      sourceId: f.id(),
      /** True when the expert had agreed to the same offer or invitation before. */
      renewed: f.boolean(),
    },
  },
  'project_consent.withdrawn': { subjectType, payload: { projectId: f.id() } },
  'project_consent.expired': { subjectType, payload: { projectId: f.id() } },
  'project_consent.used': { subjectType, payload: { projectId: f.id() } },
  'project_consent.cancelled': {
    subjectType,
    payload: {
      projectId: f.id(),
      cause: f.enum(['application_closed', 'terms_changed', 'expert_erased']),
    },
  },
});

/** The saved consent must be this expert's, and already show what the event says. */
async function savedAs(
  tx: Tx,
  event: VerifiedEventSubject,
  actors: readonly (UserRole | null)[],
  expected: { projectId: string; status: ProjectConsentStatus },
) {
  const role = event.actor?.role ?? null;
  if (event.expertId === undefined || !actors.includes(role)) return undefined;
  if (role === 'expert' && event.actor?.id !== event.expertId) return undefined;
  const [saved] = await tx
    .select({ offerId: projectConsents.offerId, invitationId: projectConsents.invitationId })
    .from(projectConsents)
    .where(
      and(
        eq(projectConsents.id, event.subjectId),
        eq(projectConsents.expertId, event.expertId),
        eq(projectConsents.projectId, expected.projectId),
        eq(projectConsents.status, expected.status),
      ),
    );
  return saved;
}

/** Who can cause each change. Null is the system. */
export const consentEvents = withEventChecks(definitions, {
  'project_consent.given': async (tx, event, { projectId, source, sourceId }) => {
    const saved = await savedAs(tx, event, ['expert'], { projectId, status: 'active' });
    if (saved === undefined) return false;
    return (source === 'offer' ? saved.offerId : saved.invitationId) === sourceId;
  },
  'project_consent.withdrawn': async (tx, event, { projectId }) =>
    (await savedAs(tx, event, ['expert'], { projectId, status: 'withdrawn' })) !== undefined,
  'project_consent.expired': async (tx, event, { projectId }) =>
    (await savedAs(tx, event, [null], { projectId, status: 'expired' })) !== undefined,
  'project_consent.used': async (tx, event, { projectId }) =>
    (await savedAs(tx, event, ['ops'], { projectId, status: 'used' })) !== undefined,
  'project_consent.cancelled': async (tx, event, { projectId }) =>
    (await savedAs(tx, event, ['expert', 'ops', null], { projectId, status: 'cancelled' })) !==
    undefined,
});
