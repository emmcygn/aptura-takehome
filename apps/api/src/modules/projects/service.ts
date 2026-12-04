import {
  jobs,
  lockUserRows,
  newId,
  projectAssignments,
  projects,
  projectStaffingState,
  users,
  type Db,
  type Tx,
} from '@aptura/db';
import type { ProjectStatus } from '@aptura/db/enums';
import { desc, eq, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { visibleDefaultProject } from '../../core/demo-visibility.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events, PROJECT_FIELDS } from './events.js';
import type { ProjectInput } from './schemas.js';

type ServiceContext = Pick<Context, 'db' | 'env' | 'deadline'>;

const WRITE_LIMIT: RateLimit = { name: 'projects.write', limit: 120, windowSeconds: 15 * 60 };

const fail = (code: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT', reason: string, message: string) =>
  new AppError({ code, reason, message });

export const projectNotFound = () => fail('NOT_FOUND', 'not_found', 'This project is unavailable.');

/** Where a project can go next. Archived is the end. */
const NEXT: Readonly<Record<ProjectStatus, readonly ProjectStatus[]>> = {
  draft: ['active', 'archived'],
  active: ['paused', 'completed'],
  paused: ['active', 'completed'],
  completed: ['archived'],
  archived: [],
};

export async function lockOpsActor(tx: Tx, actorId: string): Promise<void> {
  await lockUserRows(tx, [], [], [actorId]);
  const [actor] = await tx
    .select({ role: users.role, status: users.status, anonymizedAt: users.anonymizedAt })
    .from(users)
    .where(eq(users.id, actorId));
  if (actor?.role !== 'ops' || actor.status !== 'active' || actor.anonymizedAt !== null) {
    throw fail('FORBIDDEN', 'ops_inactive', 'Your account cannot change projects right now.');
  }
}

const columns = (input: ProjectInput) => ({
  name: input.name,
  clientName: input.clientName,
  description: input.description === '' ? null : input.description,
  requiredSkills: input.requiredSkills,
  requiredDomains: input.requiredDomains,
  headcountTarget: input.headcountTarget,
  ...(input.targetPassRatePct === undefined ? {} : { targetPassRatePct: input.targetPassRatePct }),
  startsOn: input.startsOn,
  endsOn: input.endsOn,
});

export async function createProject(
  ctx: ServiceContext,
  actorId: string,
  { input, status }: { input: ProjectInput; status: 'draft' | 'active' },
): Promise<{ projectId: string }> {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    await lockOpsActor(tx, actorId);
    const projectId = newId();
    await tx
      .insert(projects)
      .values({ id: projectId, ...columns(input), status, createdBy: actorId });
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'project.created',
      subjectType: 'project',
      subjectId: projectId,
      payload: { status },
    });
    return { projectId };
  }).catch(rethrowDatabaseError);
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

export async function updateProject(
  ctx: ServiceContext,
  actorId: string,
  { projectId, input }: { projectId: string; input: ProjectInput },
): Promise<{ projectId: string }> {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    await lockOpsActor(tx, actorId);
    const [saved] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update');
    if (saved === undefined) throw projectNotFound();
    if (saved.status === 'archived') {
      throw fail('CONFLICT', 'project_archived', 'An archived project cannot be edited.');
    }
    const next = columns(input);
    const changed = PROJECT_FIELDS.filter((field) => {
      switch (field) {
        case 'name':
          return saved.name !== next.name;
        case 'client':
          return saved.clientName !== next.clientName;
        case 'description':
          return (saved.description ?? null) !== next.description;
        case 'skills':
          return !sameList(saved.requiredSkills, next.requiredSkills);
        case 'domains':
          return !sameList(saved.requiredDomains, next.requiredDomains);
        case 'headcount':
          return saved.headcountTarget !== next.headcountTarget;
        case 'dates':
          return saved.startsOn !== next.startsOn || saved.endsOn !== next.endsOn;
        case 'target_pass_rate':
          return (
            input.targetPassRatePct !== undefined &&
            saved.targetPassRatePct !== input.targetPassRatePct
          );
      }
    });
    if (changed.length === 0) return { projectId };
    await tx.update(projects).set(next).where(eq(projects.id, projectId));
    const [first, ...rest] = changed;
    if (first !== undefined) {
      await recordModuleEvent(tx, events, {
        actor: { id: actorId, role: 'ops' },
        type: 'project.updated',
        subjectType: 'project',
        subjectId: projectId,
        payload: { changedFields: [first, ...rest] },
      });
    }
    return { projectId };
  }).catch(rethrowDatabaseError);
}

export async function setProjectStatus(
  ctx: ServiceContext,
  actorId: string,
  { projectId, status }: { projectId: string; status: ProjectStatus },
): Promise<{ status: ProjectStatus }> {
  await consumeRateLimit(ctx, WRITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx) => {
    await lockOpsActor(tx, actorId);
    const [saved] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update');
    if (saved === undefined) throw projectNotFound();
    if (saved.status === status) return { status };
    if (!NEXT[saved.status].includes(status)) {
      throw fail(
        'CONFLICT',
        'status_not_allowed',
        `A ${saved.status} project cannot become ${status}.`,
      );
    }
    await tx.update(projects).set({ status }).where(eq(projects.id, projectId));
    if (status === 'paused') {
      // Pausing makes older agreements stale, so reopening does not revive them.
      await tx
        .insert(projectStaffingState)
        .values({ projectId })
        .onConflictDoUpdate({
          target: projectStaffingState.projectId,
          set: { consentGeneration: sql`${projectStaffingState.consentGeneration} + 1` },
        });
    }
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'project.status_changed',
      subjectType: 'project',
      subjectId: projectId,
      payload: { from: saved.status, to: status },
    });
    return { status };
  }).catch(rethrowDatabaseError);
}

/** Every project with how much is going on in it, newest first. */
export async function listProjects(db: Db) {
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      clientName: projects.clientName,
      status: projects.status,
      headcountTarget: projects.headcountTarget,
      targetPassRatePct: projects.targetPassRatePct,
      startsOn: projects.startsOn,
      endsOn: projects.endsOn,
      createdAt: projects.createdAt,
      // Drizzle writes columns without their table in a one-table select, so
      // `project_id = id` here compared with the subquery's own id and every
      // count was 0 (swarm M7). Name both tables in the SQL.
      jobCount: sql<number>`(SELECT count(*)::int FROM jobs j WHERE j.project_id = projects.id)`,
      activeCount: sql<number>`(SELECT count(*)::int FROM project_assignments pa
        WHERE pa.project_id = projects.id AND pa.status = 'active')`,
      pendingInvites: sql<number>`(SELECT count(*)::int FROM project_invitations pi
        WHERE pi.project_id = projects.id AND pi.status = 'pending' AND pi.expires_at > now())`,
    })
    .from(projects)
    .where(visibleDefaultProject)
    .orderBy(desc(projects.createdAt), desc(projects.id))
    .limit(200);
  return { projects: rows };
}

export async function readProject(db: Db, projectId: string) {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (project === undefined) throw projectNotFound();
  const projectJobs = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      status: jobs.status,
      // The advertised pay, so Bring back can start from it.
      rateMinMinor: jobs.rateMinMinor,
      rateMaxMinor: jobs.rateMaxMinor,
      rateCurrency: jobs.rateCurrency,
      rateUnit: jobs.rateUnit,
    })
    .from(jobs)
    .where(eq(jobs.projectId, projectId))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));
  const [counts] = await db
    .select({
      active: sql<number>`count(*) FILTER (WHERE ${projectAssignments.status} = 'active')::int`,
    })
    .from(projectAssignments)
    .where(eq(projectAssignments.projectId, projectId));
  return {
    project: {
      id: project.id,
      name: project.name,
      clientName: project.clientName,
      description: project.description,
      status: project.status,
      requiredSkills: project.requiredSkills,
      requiredDomains: project.requiredDomains,
      headcountTarget: project.headcountTarget,
      targetPassRatePct: project.targetPassRatePct,
      startsOn: project.startsOn,
      endsOn: project.endsOn,
    },
    jobs: projectJobs,
    activeCount: counts?.active ?? 0,
    nextStatuses: NEXT[project.status],
  };
}
