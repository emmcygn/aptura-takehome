import {
  applications,
  expertProfiles,
  jobs,
  lockUserRows,
  projectAssignments,
  projects,
  projectStaffingState,
  users,
  type Db,
} from '@aptura/db';
import type { RemovalReason } from '@aptura/db/enums';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { ApplicationLifecycle } from '../../contracts/application-lifecycle.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This assignment is unavailable.',
  });
const alreadyRemoved = () =>
  new AppError({
    code: 'CONFLICT',
    reason: 'already_removed',
    message: 'This assignment has already ended.',
  });
const wrongRole = () =>
  new AppError({ code: 'FORBIDDEN', reason: 'wrong_role', message: 'You do not have access.' });

export async function removeAssignment(
  db: Db,
  lifecycle: ApplicationLifecycle,
  input: {
    assignmentId: string;
    actorId: string;
    reason: RemovalReason;
    note?: string | undefined;
  },
  deadline?: AbortSignal,
) {
  return retryableTransaction(db, async (tx) => {
    checkRequestDeadline(deadline);
    const [link] = await tx
      .select({
        expertId: projectAssignments.expertId,
        projectId: projectAssignments.projectId,
        applicationId: projectAssignments.applicationId,
      })
      .from(projectAssignments)
      .where(eq(projectAssignments.id, input.assignmentId));
    if (link === undefined) throw notFound();

    await lockUserRows(tx, [link.expertId], [], [input.actorId]);
    const [actor] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, input.actorId),
          eq(users.role, 'ops'),
          eq(users.status, 'active'),
          isNull(users.anonymizedAt),
        ),
      );
    if (actor === undefined) throw wrongRole();
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, link.projectId))
      .for('no key update');
    const [staffingState] = await tx
      .select({ revision: projectStaffingState.capacityRevision })
      .from(projectStaffingState)
      .where(eq(projectStaffingState.projectId, link.projectId))
      .for('no key update');

    let application: { id: string; expertId: string; status: 'staffed' } | null = null;
    if (link.applicationId !== null) {
      const [job] = await tx
        .select({ id: jobs.id })
        .from(applications)
        .innerJoin(jobs, eq(jobs.id, applications.jobId))
        .where(
          and(eq(applications.id, link.applicationId), eq(applications.expertId, link.expertId)),
        );
      if (job !== undefined) {
        await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, job.id)).for('share');
      }
      await tx
        .select({ id: expertProfiles.userId })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, link.expertId))
        .for('key share');
      await lifecycle.lock(tx, link.expertId, [link.applicationId]);
      const [saved] = await tx
        .select({
          id: applications.id,
          expertId: applications.expertId,
          status: applications.status,
        })
        .from(applications)
        .where(
          and(eq(applications.id, link.applicationId), eq(applications.expertId, link.expertId)),
        );
      application = saved?.status === 'staffed' ? { ...saved, status: 'staffed' } : null;
    }

    const [assignment] = await tx
      .select({
        status: projectAssignments.status,
        expertId: projectAssignments.expertId,
        projectId: projectAssignments.projectId,
        applicationId: projectAssignments.applicationId,
      })
      .from(projectAssignments)
      .where(eq(projectAssignments.id, input.assignmentId))
      .for('no key update');
    if (assignment === undefined) throw notFound();
    if (assignment.status !== 'active') throw alreadyRemoved();
    if (
      assignment.expertId !== link.expertId ||
      assignment.projectId !== link.projectId ||
      assignment.applicationId !== link.applicationId
    ) {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'stale_state',
        message: 'Reload and try again.',
      });
    }

    const [changed] = await tx
      .update(projectAssignments)
      .set({
        status: 'removed',
        endedAt: sql`clock_timestamp()`,
        removalReason: input.reason,
        removalNote: input.note ?? null,
        removedBy: input.actorId,
      })
      .where(
        and(eq(projectAssignments.id, input.assignmentId), eq(projectAssignments.status, 'active')),
      )
      .returning({ endedAt: projectAssignments.endedAt });
    if (changed === undefined) throw alreadyRemoved();

    const nextRevision = (staffingState?.revision ?? 1) + 1;
    if (staffingState === undefined) {
      await tx
        .insert(projectStaffingState)
        .values({ projectId: link.projectId, capacityRevision: nextRevision });
    } else {
      await tx
        .update(projectStaffingState)
        .set({ capacityRevision: nextRevision })
        .where(
          and(
            eq(projectStaffingState.projectId, link.projectId),
            eq(projectStaffingState.capacityRevision, staffingState.revision),
          ),
        );
    }

    if (application !== null) {
      const [other] = await tx
        .select({ id: projectAssignments.id })
        .from(projectAssignments)
        .where(
          and(
            eq(projectAssignments.applicationId, application.id),
            eq(projectAssignments.status, 'active'),
            ne(projectAssignments.id, input.assignmentId),
          ),
        )
        .limit(1);
      if (other === undefined) {
        await lifecycle.change(tx, application, {
          kind: 'unstaffed',
          opsId: input.actorId,
          assignmentId: input.assignmentId,
        });
      }
    }

    await recordModuleEvent(tx, events, {
      actor: { id: input.actorId, role: 'ops' },
      expertId: link.expertId,
      type: 'project_assignment.removed',
      subjectType: 'project_assignment',
      subjectId: input.assignmentId,
      payload: {
        projectId: link.projectId,
        applicationId: link.applicationId,
        reason: input.reason,
      },
    });
    checkRequestDeadline(deadline);
    return {
      assignmentId: input.assignmentId,
      status: 'removed' as const,
      endedAt: changed.endedAt,
    };
  }).catch(rethrowDatabaseError);
}
