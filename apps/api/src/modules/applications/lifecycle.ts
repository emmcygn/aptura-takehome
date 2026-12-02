import type {
  ApplicationLifecycle,
  LifecycleChange,
  LockedApplication,
} from '../../contracts/application-lifecycle.js';
import type { ApplicationStatus, Tx } from '@aptura/db';
import { sql } from 'drizzle-orm';
import { recordModuleEvent } from '../../core/events/record-event.js';
import {
  advanceApplication,
  changeStatus,
  listOnboardingApplications,
  lockApplications,
  staleState,
} from './advance.js';
import { events } from './events.js';

async function databaseNow(tx: Tx): Promise<Date> {
  const [row] = await tx.execute<{ now: string }>(
    sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
  );
  if (row === undefined) throw new Error('The database clock is unavailable');
  return new Date(row.now);
}

/**
 * The only status each change can start from. `canTransition` is not enough:
 * it also allows other people's decisions, such as ops declining someone in
 * onboarding.
 */
const STARTS_FROM = {
  offer_sent: 'passed',
  offer_accepted: 'offered',
  offer_declined: 'offered',
  staffed: 'ready',
  unstaffed: 'staffed',
} as const satisfies Record<LifecycleChange['kind'], ApplicationStatus>;

async function change(
  tx: Tx,
  application: LockedApplication,
  input: LifecycleChange,
): Promise<void> {
  if (application.status !== STARTS_FROM[input.kind]) throw staleState();
  const event = {
    subjectType: 'application' as const,
    subjectId: application.id,
    expertId: application.expertId,
  };
  const from = application.status;
  switch (input.kind) {
    case 'offer_sent':
      return changeStatus(tx, application, 'offered');
    case 'offer_accepted':
      return changeStatus(tx, application, 'onboarding');
    case 'offer_declined':
      // The expert's own decision: there is no reviewer and no reason.
      await changeStatus(tx, application, 'declined', {
        decidedAt: await databaseNow(tx),
        decidedBy: null,
        declineReason: null,
      });
      await recordModuleEvent(tx, events, {
        ...event,
        actor: { id: application.expertId, role: 'expert' },
        type: 'application.declined',
        payload: { from, to: 'declined', cause: 'offer_declined' },
      });
      return;
    case 'staffed':
      await changeStatus(tx, application, 'staffed');
      await recordModuleEvent(tx, events, {
        ...event,
        actor: { id: input.opsId, role: 'ops' },
        type: 'application.staffed',
        payload: { from: 'ready', to: 'staffed', assignmentId: input.assignmentId },
      });
      return;
    case 'unstaffed':
      await changeStatus(tx, application, 'ready');
      await recordModuleEvent(tx, events, {
        ...event,
        actor: input.opsId === null ? null : { id: input.opsId, role: 'ops' },
        type: 'application.unstaffed',
        payload: { from: 'staffed', to: 'ready', assignmentId: input.assignmentId },
      });
  }
}

export const applicationLifecycle: ApplicationLifecycle = {
  lock: lockApplications,
  change,
  advance: advanceApplication,
  listOnboarding: listOnboardingApplications,
};
