import {
  applications,
  jobs,
  lockUserRows,
  newId,
  offers,
  projectAssignments,
  projectAssignmentTerms,
  projectConsents,
  projects,
  projectStaffingState,
  type Db,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { readDecisionClock } from '../../core/pipeline/consent.js';
import { retryableTransaction } from '../../core/transaction.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import {
  checkAssignment,
  checkScope,
  type AssignmentFacts,
  type CanSave,
  type LockedRows,
} from './assignment-check.js';
import { consentTermsMatch, readFacts, readScope, scopeError } from './assignment-reads.js';
import { assignReplySchema, type assignInputSchema } from './assignment-schemas.js';
import { events } from './events.js';

type AssignInput = z.infer<typeof assignInputSchema> & {
  /** From the session. The caller never sends this. */
  actorId: string;
};
type AssignReply = z.infer<typeof assignReplySchema>;

function exactlyOne<Row>(rows: readonly Row[], what: string): Row {
  const [row, ...others] = rows;
  if (row === undefined || others.length > 0) throw new Error(`Expected to save one ${what}`);
  return row;
}

/**
 * Locks the application, offers and consents ops chose, in the shared order.
 * Returns null if the application isn't this expert's, for this project. Then
 * nothing more is locked, and the checks refuse.
 */
async function lockChoice(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  { projectId, expertId, expected }: AssignInput,
): Promise<LockedRows | null> {
  const { applicationId } = expected;
  const findJob = async () => {
    const [found] = await tx
      .select({ jobId: jobs.id })
      .from(applications)
      .innerJoin(jobs, eq(jobs.id, applications.jobId))
      .where(
        and(
          eq(applications.id, applicationId),
          eq(applications.expertId, expertId),
          eq(jobs.projectId, projectId),
        ),
      );
    return found?.jobId;
  };
  const jobId = await findJob();
  if (jobId === undefined) return null;
  await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).for('share');
  if ((await findJob()) !== jobId) return null;

  await lifecycle.lock(tx, expertId, [applicationId]);
  const lockedOffers = await tx
    .select({ id: offers.id })
    .from(offers)
    .where(eq(offers.applicationId, applicationId))
    .orderBy(asc(offers.id))
    .for('share');
  const lockedConsents = await tx
    .select({ id: projectConsents.id })
    .from(projectConsents)
    .where(eq(projectConsents.expertId, expertId))
    .orderBy(asc(projectConsents.id))
    .for('no key update');
  return {
    jobId,
    applicationId,
    offerIds: lockedOffers.map(({ id }) => id),
    consentIds: lockedConsents.map(({ id }) => id),
  };
}

/** Every change must affect exactly one row, or everything rolls back. */
async function saveAssignment(
  tx: Tx,
  lifecycle: ApplicationLifecycle,
  { actorId, projectId, expertId }: AssignInput,
  selection: CanSave['selection'],
  project: AssignmentFacts['project'],
  capacityRevision: number | null,
  clock: string,
): Promise<string> {
  const { applicationId, offerId, consentId, terms } = selection;
  const now = sql`${clock}::timestamptz`;
  const assignmentId = newId();

  exactlyOne(
    await tx
      .update(projectConsents)
      .set({ status: 'used', endedAt: now })
      .where(
        and(
          eq(projectConsents.id, consentId),
          eq(projectConsents.expertId, expertId),
          eq(projectConsents.projectId, projectId),
          eq(projectConsents.offerId, offerId),
          isNull(projectConsents.invitationId),
          eq(projectConsents.status, 'active'),
          eq(projectConsents.consentGeneration, project.consentGeneration),
          eq(projectConsents.requirementsRevision, project.requirementsRevision),
          sql`${projectConsents.expiresAt} > ${now}`,
          sql`(${projectConsents.startsOn} IS NULL
            OR ${projectConsents.startsOn} >= (${now} AT TIME ZONE 'UTC')::date)`,
          consentTermsMatch(terms),
        ),
      )
      .returning({ id: projectConsents.id }),
    'used consent',
  );
  exactlyOne(
    await tx
      .insert(projectAssignments)
      .values({
        id: assignmentId,
        projectId,
        expertId,
        applicationId,
        offerId,
        assignedBy: actorId,
        assignedAt: now,
      })
      .returning({ id: projectAssignments.id }),
    'assignment',
  );
  exactlyOne(
    await tx
      .insert(projectAssignmentTerms)
      .values({ assignmentId, consentId, ...terms })
      .returning({ id: projectAssignmentTerms.assignmentId }),
    'set of terms',
  );
  const nextRevision = (capacityRevision ?? 1) + 1;
  const state = exactlyOne(
    capacityRevision === null
      ? await tx
          .insert(projectStaffingState)
          .values({ projectId, capacityRevision: nextRevision })
          .returning({ revision: projectStaffingState.capacityRevision })
      : await tx
          .update(projectStaffingState)
          .set({ capacityRevision: nextRevision })
          .where(
            and(
              eq(projectStaffingState.projectId, projectId),
              eq(projectStaffingState.capacityRevision, capacityRevision),
            ),
          )
          .returning({ revision: projectStaffingState.capacityRevision }),
    'staffing state',
  );
  if (state.revision !== nextRevision) throw new Error('The capacity revision is wrong');

  await lifecycle.change(
    tx,
    { id: applicationId, expertId, status: 'ready' },
    { kind: 'staffed', opsId: actorId, assignmentId },
  );
  const actor = { id: actorId, role: 'ops' } as const;
  await recordModuleEvent(tx, events, {
    actor,
    type: 'project_consent.used',
    subjectType: 'project_consent',
    subjectId: consentId,
    expertId,
    payload: { projectId },
  });
  await recordModuleEvent(tx, events, {
    actor,
    type: 'project_assignment.created',
    subjectType: 'project_assignment',
    subjectId: assignmentId,
    expertId,
    payload: { projectId, applicationId, consentId, overTarget: false },
  });
  return assignmentId;
}

/**
 * Assigns one expert, or saves nothing. Being `ready` proves nothing here: the
 * expert can withdraw consent afterwards, so every fact is read again after
 * all the locks, and checked at one exact time.
 */
export async function assignExpert(
  db: Db,
  lifecycle: ApplicationLifecycle,
  input: AssignInput,
  deadline?: AbortSignal,
): Promise<AssignReply> {
  const { actorId, projectId, expertId, expected } = input;
  return retryableTransaction(db, async (tx) => {
    checkRequestDeadline(deadline);
    await lockUserRows(tx, [expertId], [], [actorId]);
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('no key update');
    const stopped = checkScope(await readScope(tx, { actorId, projectId, expertId }));
    if (stopped?.kind === 'error') throw scopeError(stopped.reason);
    if (stopped !== null) return assignReplySchema.parse({ expertId, ...stopped.refusal });

    const [state] = await tx
      .select({ capacityRevision: projectStaffingState.capacityRevision })
      .from(projectStaffingState)
      .where(eq(projectStaffingState.projectId, projectId))
      .for('no key update');
    const locked = await lockChoice(tx, lifecycle, input);

    // No decision locks after this.
    const clock = await readDecisionClock(tx);
    const facts = await readFacts(tx, {
      projectId,
      expertId,
      clock,
      lockedApplicationId: locked?.applicationId,
    });
    const result = checkAssignment(facts, clock, expected, locked);
    if (result.kind === 'refused') {
      return assignReplySchema.parse({ expertId, ...result.refusal });
    }

    const assignmentId = await saveAssignment(
      tx,
      lifecycle,
      input,
      result.selection,
      facts.project,
      state?.capacityRevision ?? null,
      clock,
    );
    const reply = assignReplySchema.parse({ expertId, status: 'assigned', assignmentId });
    checkRequestDeadline(deadline);
    return reply;
  }).catch(rethrowDatabaseError);
}
