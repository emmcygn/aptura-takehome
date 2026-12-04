import {
  projectCallInvitees,
  projectCalls,
  projectInvitations,
  projects,
  type Tx,
} from '@aptura/db';
import { PROJECT_STATUSES } from '@aptura/db/enums';
import { and, eq, sql } from 'drizzle-orm';
import {
  defineEvents,
  withEventChecks,
  type VerifiedEventSubject,
} from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

export const PROJECT_FIELDS = [
  'name',
  'client',
  'description',
  'skills',
  'domains',
  'headcount',
  'dates',
  'target_pass_rate',
] as const;

const definitions = defineEvents({
  'project.created': { subjectType: 'project', payload: { status: f.enum(['draft', 'active']) } },
  'project.updated': {
    subjectType: 'project',
    payload: { changedFields: f.enumList(PROJECT_FIELDS) },
  },
  'project.status_changed': {
    subjectType: 'project',
    payload: { from: f.enum(PROJECT_STATUSES), to: f.enum(PROJECT_STATUSES) },
  },
  'project_invitation.sent': {
    subjectType: 'project_invitation',
    payload: { projectId: f.id(), kind: f.enum(['invite', 'reactivation']) },
  },
  /** The expert opened the invitation from the email link or their Projects page. */
  'project_invitation.opened': {
    subjectType: 'project_invitation',
    payload: { projectId: f.id() },
  },
  'project_invitation.accepted': {
    subjectType: 'project_invitation',
    payload: { projectId: f.id() },
  },
  'project_invitation.declined': {
    subjectType: 'project_invitation',
    payload: { projectId: f.id() },
  },
  'project_call.scheduled': {
    subjectType: 'project_call',
    payload: {
      projectId: f.id(),
      kind: f.enum(['group', 'one_to_one']),
      inviteeCount: f.number(),
    },
  },
});

const byOps = (event: VerifiedEventSubject) => event.actor?.role === 'ops';

async function savedInvitation(
  tx: Tx,
  event: VerifiedEventSubject,
  projectId: string,
  status?: 'pending' | 'accepted' | 'declined',
) {
  if (event.expertId === undefined) return false;
  const [saved] = await tx
    .select({ id: projectInvitations.id })
    .from(projectInvitations)
    .where(
      and(
        eq(projectInvitations.id, event.subjectId),
        eq(projectInvitations.expertId, event.expertId),
        eq(projectInvitations.projectId, projectId),
        ...(status === undefined ? [] : [eq(projectInvitations.status, status)]),
      ),
    );
  return saved !== undefined;
}

/** Ops causes every project change and every invitation sent. The expert answers their own. */
export const events = withEventChecks(definitions, {
  'project.created': async (tx, event, { status }) => {
    const [saved] = await tx.select().from(projects).where(eq(projects.id, event.subjectId));
    return byOps(event) && saved?.status === status && saved.createdBy === event.actor?.id;
  },
  'project.updated': async (tx, event) => {
    const [saved] = await tx.select().from(projects).where(eq(projects.id, event.subjectId));
    return byOps(event) && saved !== undefined;
  },
  'project.status_changed': async (tx, event, { to }) => {
    const [saved] = await tx.select().from(projects).where(eq(projects.id, event.subjectId));
    return byOps(event) && saved?.status === to;
  },
  'project_invitation.sent': async (tx, event, { projectId }) =>
    byOps(event) && (await savedInvitation(tx, event, projectId)),
  'project_invitation.opened': async (tx, event, { projectId }) =>
    event.actor?.role === 'expert' &&
    event.actor.id === event.expertId &&
    (await savedInvitation(tx, event, projectId)),
  'project_invitation.accepted': async (tx, event, { projectId }) =>
    event.actor?.role === 'expert' &&
    event.actor.id === event.expertId &&
    (await savedInvitation(tx, event, projectId, 'accepted')),
  'project_invitation.declined': async (tx, event, { projectId }) =>
    event.actor?.role === 'expert' &&
    event.actor.id === event.expertId &&
    (await savedInvitation(tx, event, projectId, 'declined')),
  'project_call.scheduled': async (tx, event, { projectId, kind, inviteeCount }) => {
    const [saved] = await tx
      .select({
        projectId: projectCalls.projectId,
        kind: projectCalls.kind,
        createdBy: projectCalls.createdBy,
      })
      .from(projectCalls)
      .where(eq(projectCalls.id, event.subjectId));
    const [invitees] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(projectCallInvitees)
      .where(eq(projectCallInvitees.callId, event.subjectId));
    return (
      byOps(event) &&
      saved?.projectId === projectId &&
      saved.kind === kind &&
      saved.createdBy === event.actor?.id &&
      invitees?.count === inviteeCount
    );
  },
});
