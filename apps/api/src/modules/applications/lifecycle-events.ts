import { applications, type ApplicationStatus, type Tx } from '@aptura/db';
import { APPLICATION_STATUSES } from '@aptura/db/enums';
import { and, eq } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

const subjectType = 'application';

const definitions = defineEvents({
  'application.created': {
    subjectType,
    payload: { jobId: f.id(), carriedSteps: f.number() },
  },
  'application.submitted': {
    subjectType,
    /** `revision` is the listing the expert saw. */
    payload: { jobId: f.id(), fileId: f.id(), revision: f.number(), oneClick: f.boolean() },
  },
  'application.advanced': {
    subjectType,
    payload: { from: f.enum(['submitted']), to: f.enum(['in_assessment']) },
  },
  'application.passed': {
    subjectType,
    payload: {
      from: f.enum(['submitted', 'in_assessment']),
      to: f.enum(['passed']),
      waivedSteps: f.number(),
    },
  },
  'application.declined': {
    subjectType,
    payload: {
      from: f.enum(APPLICATION_STATUSES),
      to: f.enum(['declined']),
      cause: f.enum(['ops_decision', 'offer_declined']),
    },
  },
  'application.withdrawn': {
    subjectType,
    payload: { from: f.enum(APPLICATION_STATUSES), to: f.enum(['withdrawn']) },
  },
  'application.onboarded': {
    subjectType,
    payload: { from: f.enum(['onboarding']), to: f.enum(['ready']) },
  },
  'application.staffed': {
    subjectType,
    payload: { from: f.enum(['ready']), to: f.enum(['staffed']), assignmentId: f.id() },
  },
  'application.unstaffed': {
    subjectType,
    payload: { from: f.enum(['staffed']), to: f.enum(['ready']), assignmentId: f.id() },
  },
  'application.cv_replaced': { subjectType, payload: { fileId: f.id() } },
});

type Actors = readonly (ApplicationActor | null)[];
type ApplicationActor = 'expert' | 'ops';

/** The saved application must be this expert's, and already show what the event says. */
async function savedAs(
  tx: Tx,
  event: VerifiedEventSubject,
  actors: Actors,
  expected: Partial<typeof applications.$inferSelect> & { status?: ApplicationStatus },
): Promise<boolean> {
  const role = event.actor?.role ?? null;
  if (event.expertId === undefined || !actors.includes(role)) return false;
  if (role === 'expert' && event.actor?.id !== event.expertId) return false;
  const [saved] = await tx
    .select()
    .from(applications)
    .where(and(eq(applications.id, event.subjectId), eq(applications.expertId, event.expertId)));
  return (
    saved !== undefined &&
    Object.entries(expected).every(([field, value]) => saved[field as keyof typeof saved] === value)
  );
}

/** Who can cause each status change. Null is the system, such as a worker. */
export const lifecycleEvents = withEventChecks(definitions, {
  'application.created': (tx, event, { jobId, carriedSteps }) =>
    carriedSteps < 0 || !Number.isInteger(carriedSteps)
      ? Promise.resolve(false)
      : savedAs(tx, event, ['expert'], { jobId }),
  'application.submitted': (tx, event, { jobId, fileId, revision }) =>
    revision < 1 || !Number.isInteger(revision)
      ? Promise.resolve(false)
      : savedAs(tx, event, ['expert'], { jobId, cvFileId: fileId }),
  'application.advanced': (tx, event, { to }) => savedAs(tx, event, [null], { status: to }),
  'application.passed': (tx, event, { to, waivedSteps }) =>
    waivedSteps < 0 || !Number.isInteger(waivedSteps)
      ? Promise.resolve(false)
      : savedAs(tx, event, ['ops'], { status: to }),
  'application.declined': (tx, event, { to, cause }) =>
    savedAs(tx, event, [cause === 'ops_decision' ? 'ops' : 'expert'], { status: to }),
  'application.withdrawn': (tx, event, { to }) => savedAs(tx, event, ['expert'], { status: to }),
  'application.onboarded': (tx, event, { to }) => savedAs(tx, event, [null], { status: to }),
  'application.staffed': (tx, event, { to }) => savedAs(tx, event, ['ops'], { status: to }),
  'application.unstaffed': (tx, event, { to }) => savedAs(tx, event, ['ops', null], { status: to }),
  'application.cv_replaced': (tx, event, { fileId }) =>
    savedAs(tx, event, ['expert'], { cvFileId: fileId }),
});
