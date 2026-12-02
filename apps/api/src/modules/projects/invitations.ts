import { createHash } from 'node:crypto';
import {
  events as eventRows,
  expertProfiles,
  jobs,
  lockUserRows,
  projectInvitations,
  projects,
  users,
  type Db,
  type ProjectInvitationStatus,
  type Tx,
} from '@aptura/db';
import { and, asc, eq, ilike, inArray, isNull, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { claimProjectOutreach } from '../../core/email/project-outreach.js';
import {
  fitReasons,
  readReturningExperts,
  readRoleDetails,
} from '../../core/email/project-role.js';
import { sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import { rethrowDatabaseError } from '../../core/errors/database-connection.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import {
  cappedCount,
  clampLimit,
  containsPattern,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../core/paging.js';
import { checkRequestDeadline } from '../../core/http/deadline.js';
import { consumeRateLimit, type RateLimit } from '../../core/rate-limit.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';
import { lockOpsActor, projectNotFound } from './service.js';

type ServiceContext = Pick<Context, 'db' | 'env' | 'deadline' | 'seams'>;

const INVITE_LIMIT: RateLimit = { name: 'projects.invite', limit: 60, windowSeconds: 15 * 60 };
const RESPOND_LIMIT: RateLimit = { name: 'projects.respond', limit: 60, windowSeconds: 15 * 60 };
const EXPIRES_DAYS = 14;

export type InviteKind = 'invite' | 'reactivation';

export interface Pay {
  rateMinor: number;
  currency: string;
  rateUnit: 'hour' | 'day' | 'task' | 'case' | 'fixed';
  hoursPerWeek: number | null;
  startsOn: string | null;
}

export type InviteOutcome =
  | { expertId: string; result: 'sent'; invitationId: string }
  /** The same click was already processed, or a pending invitation exists. */
  | { expertId: string; result: 'already_sent' | 'already_invited'; invitationId: string }
  | { expertId: string; result: 'not_eligible' }
  /** Emailed about this project in the last 7 days, by Bring back or the re-staff list. */
  | { expertId: string; result: 'already_contacted'; contactedAt: Date };

/** One stable UUID for (project, expert, key), so a repeat of the same click finds the same row. */
export function invitationIdFor(projectId: string, expertId: string, key: string): string {
  const hex = createHash('sha256')
    .update(`project_invitation:${projectId}:${expertId}:${key}`)
    .digest('hex');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const firstName = (fullName: string) => fullName.trim().split(/\s+/)[0] ?? fullName;
const expertLink = (env: ServiceContext['env'], invitationId: string) =>
  `${env.EXPERT_APP_URL.replace(/\/$/, '')}/projects?invitation=${invitationId}`;

export interface SendInput {
  projectId: string;
  expertIds: readonly string[];
  pay: Pay;
  message: string | null;
  idempotencyKey: string;
  kind: InviteKind;
  /** For reactivation: the name of the project each expert did well on. */
  pastProjects?: ReadonlyMap<string, string>;
}

/** Records one invitation per expert and queues its email, all in one transaction. */
export async function sendInvitations(
  ctx: ServiceContext,
  actorId: string,
  input: SendInput,
): Promise<{ outcomes: InviteOutcome[] }> {
  await consumeRateLimit(ctx, INVITE_LIMIT, [actorId]);
  checkRequestDeadline(ctx.deadline);
  const expertIds = [...new Set(input.expertIds.map((id) => id.toLowerCase()))].sort();
  return retryableTransaction(ctx.db, async (tx) => {
    // Users first, in ID order, then the project.
    await lockUserRows(tx, [], [], [actorId, ...expertIds]);
    await lockOpsActor(tx, actorId);
    const [project] = await tx
      .select({ id: projects.id, name: projects.name, status: projects.status })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .for('share');
    if (project === undefined) throw projectNotFound();
    if (project.status !== 'active') {
      throw new AppError({
        code: 'CONFLICT',
        reason: 'project_not_active',
        message: 'Make the project active before inviting people.',
      });
    }
    const people = new Map(
      (
        await tx
          .select({
            id: users.id,
            fullName: users.fullName,
            status: users.status,
            anonymizedAt: users.anonymizedAt,
            poolStatus: expertProfiles.poolStatus,
          })
          .from(users)
          .innerJoin(expertProfiles, eq(expertProfiles.userId, users.id))
          .where(inArray(users.id, expertIds))
      ).map((row) => [row.id, row]),
    );
    const outcomes: InviteOutcome[] = [];
    const expiresAt = new Date(Date.now() + EXPIRES_DAYS * 86_400_000);
    // What the work is, and who has worked with us before, for the email copy.
    const role = await readRoleDetails(tx, input.projectId);
    const returning = await readReturningExperts(tx, input.projectId, expertIds);
    const when = {
      ...role,
      ...(input.pay.hoursPerWeek === null ? {} : { hoursPerWeek: input.pay.hoursPerWeek }),
      ...(input.pay.startsOn === null ? {} : { startsOn: input.pay.startsOn }),
    };
    for (const expertId of expertIds) {
      const person = people.get(expertId);
      if (
        person === undefined ||
        person.status !== 'active' ||
        person.anonymizedAt !== null ||
        person.poolStatus !== 'active'
      ) {
        outcomes.push({ expertId, result: 'not_eligible' });
        continue;
      }
      const invitationId = invitationIdFor(input.projectId, expertId, input.idempotencyKey);
      // An old pending invitation that ran out of time must not block a new one.
      await tx
        .update(projectInvitations)
        .set({ status: 'expired' })
        .where(
          and(
            eq(projectInvitations.projectId, input.projectId),
            eq(projectInvitations.expertId, expertId),
            eq(projectInvitations.status, 'pending'),
            sql`${projectInvitations.expiresAt} <= now()`,
          ),
        );
      if (input.kind === 'reactivation') {
        // The shared rule: one outreach per expert and project in 7 days (core/email).
        const contactedAt = await claimProjectOutreach(tx, {
          projectId: input.projectId,
          expertId,
        });
        if (contactedAt !== null) {
          const [same] = await tx
            .select({ id: projectInvitations.id })
            .from(projectInvitations)
            .where(eq(projectInvitations.id, invitationId));
          outcomes.push(
            same === undefined
              ? { expertId, result: 'already_contacted', contactedAt }
              : { expertId, result: 'already_sent', invitationId },
          );
          continue;
        }
      }
      const inserted = await tx
        .insert(projectInvitations)
        .values({
          id: invitationId,
          projectId: input.projectId,
          expertId,
          rateMinor: input.pay.rateMinor,
          currency: input.pay.currency,
          rateUnit: input.pay.rateUnit,
          hoursPerWeek: input.pay.hoursPerWeek,
          startsOn: input.pay.startsOn,
          message: input.message,
          expiresAt,
          createdBy: actorId,
        })
        .onConflictDoNothing()
        .returning({ id: projectInvitations.id });
      if (inserted.length === 0) {
        const [same] = await tx
          .select({ id: projectInvitations.id })
          .from(projectInvitations)
          .where(eq(projectInvitations.id, invitationId));
        if (same !== undefined) {
          outcomes.push({ expertId, result: 'already_sent', invitationId });
          continue;
        }
        const [pending] = await tx
          .select({ id: projectInvitations.id })
          .from(projectInvitations)
          .where(
            and(
              eq(projectInvitations.projectId, input.projectId),
              eq(projectInvitations.expertId, expertId),
              eq(projectInvitations.status, 'pending'),
            ),
          );
        outcomes.push({
          expertId,
          result: 'already_invited',
          invitationId: pending?.id ?? invitationId,
        });
        continue;
      }
      await recordModuleEvent(tx, events, {
        actor: { id: actorId, role: 'ops' },
        type: 'project_invitation.sent',
        subjectType: 'project_invitation',
        subjectId: invitationId,
        expertId,
        payload: { projectId: input.projectId, kind: input.kind },
      });
      const name = firstName(person.fullName);
      const pay = {
        rateMinor: input.pay.rateMinor,
        currency: input.pay.currency,
        rateUnit: input.pay.rateUnit,
      };
      const history = returning.get(expertId);
      const past = input.pastProjects?.get(expertId) ?? history?.pastProjectName;
      const reasons = fitReasons(history?.shared ?? []);
      await sendTemplatedEmail(tx, {
        to: { userId: expertId },
        template: input.kind === 'invite' ? 'project.invited' : 'expert.reactivation',
        vars:
          input.kind === 'invite'
            ? {
                firstName: name,
                projectName: project.name,
                pay,
                ...(input.message === null ? {} : { message: input.message }),
                expiresOn: expiresAt.toISOString().slice(0, 10),
                inviteUrl: expertLink(ctx.env, invitationId),
                // Someone who has finished a project with us is thanked for it.
                ...(past === undefined ? {} : { pastProjectName: past }),
                ...when,
              }
            : {
                firstName: name,
                projectName: project.name,
                ...(past === undefined ? {} : { pastProjectName: past }),
                pay,
                inviteUrl: expertLink(ctx.env, invitationId),
                ...(reasons.length === 0 ? {} : { fitReasons: reasons }),
                ...when,
              },
        dedupeKey: `project_invitation.sent:${invitationId}`,
        ...(input.kind === 'reactivation' ? { outreach: { projectId: input.projectId } } : {}),
      });
      outcomes.push({ expertId, result: 'sent', invitationId });
    }
    return { outcomes };
  }).catch(rethrowDatabaseError);
}

/** Pending, but past its date, reads as expired. The row changes the next time anyone writes. */
const statusSql = sql<ProjectInvitationStatus>`CASE WHEN ${projectInvitations.status} = 'pending' AND ${projectInvitations.expiresAt} <= now() THEN 'expired' ELSE ${projectInvitations.status}::text END`;

const PROJECT_INVITATION_ORDER: Keyset = {
  sort: projectInvitations.createdAt,
  cast: 'timestamptz',
  id: projectInvitations.id,
  direction: 'desc',
};

/**
 * The signed-in expert's own invitations, newest first, 20 at a time. Nobody else's are ever
 * read. Backed by `project_invitations_expert_idx`.
 */
export async function readMyInvitations(
  db: Db,
  expertId: string,
  input: { cursor?: string | undefined; limit?: number } = {},
) {
  const limit = clampLimit(input.limit, 20);
  const found = await db
    .select({
      pageKey: keysetKey(PROJECT_INVITATION_ORDER),
      id: projectInvitations.id,
      projectId: projectInvitations.projectId,
      projectName: projects.name,
      projectStatus: projects.status,
      status: statusSql,
      rateMinor: projectInvitations.rateMinor,
      currency: projectInvitations.currency,
      rateUnit: projectInvitations.rateUnit,
      hoursPerWeek: projectInvitations.hoursPerWeek,
      startsOn: projectInvitations.startsOn,
      message: projectInvitations.message,
      expiresAt: projectInvitations.expiresAt,
      createdAt: projectInvitations.createdAt,
    })
    .from(projectInvitations)
    .innerJoin(projects, eq(projects.id, projectInvitations.projectId))
    .where(
      and(
        eq(projectInvitations.expertId, expertId),
        keysetAfter(PROJECT_INVITATION_ORDER, input.cursor),
      ),
    )
    .orderBy(...keysetOrder(PROJECT_INVITATION_ORDER))
    .limit(limit + 1);
  const { items: rows, nextCursor } = toPage(found, limit, (row) => [row.pageKey, row.id]);
  const projectIds = [...new Set(rows.map((row) => row.projectId))];
  const openJobs =
    projectIds.length === 0
      ? []
      : await db
          .select({ id: jobs.id, title: jobs.title, projectId: jobs.projectId })
          .from(jobs)
          .where(and(inArray(jobs.projectId, projectIds), eq(jobs.status, 'published')))
          .orderBy(asc(jobs.title), asc(jobs.id));
  return {
    nextCursor,
    invitations: rows.map(({ projectId, projectStatus, pageKey: _pageKey, ...row }) => ({
      ...row,
      open: projectStatus === 'active',
      jobs: openJobs
        .filter((job) => job.projectId === projectId)
        .map(({ id, title }) => ({ id, title })),
    })),
  };
}

const notFound = () =>
  new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This invitation is unavailable.',
  });

/** Locks the expert, then their own invitation. Anyone else's looks like it does not exist. */
async function lockOwnInvitation(tx: Tx, expertId: string, invitationId: string) {
  await lockUserRows(tx, [], [], [expertId]);
  const [row] = await tx
    .select()
    .from(projectInvitations)
    .where(and(eq(projectInvitations.id, invitationId), eq(projectInvitations.expertId, expertId)))
    .for('update');
  if (row === undefined) throw notFound();
  return row;
}

/** Records, once, that the expert opened the link. Never changes the invitation. */
export async function markInvitationOpened(
  ctx: ServiceContext,
  expertId: string,
  invitationId: string,
): Promise<{ recorded: boolean }> {
  return retryableTransaction(ctx.db, async (tx) => {
    const invitation = await lockOwnInvitation(tx, expertId, invitationId);
    const [already] = await tx
      .select({ id: eventRows.id })
      .from(eventRows)
      .where(
        and(eq(eventRows.type, 'project_invitation.opened'), eq(eventRows.subjectId, invitationId)),
      )
      .limit(1);
    if (already !== undefined) return { recorded: false };
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      type: 'project_invitation.opened',
      subjectType: 'project_invitation',
      subjectId: invitationId,
      expertId,
      payload: { projectId: invitation.projectId },
    });
    return { recorded: true };
  }).catch(rethrowDatabaseError);
}

export type RespondResult =
  | { status: 'accepted'; jobs: { id: string; title: string }[] }
  | { status: 'declined' }
  | { status: 'expired' }
  | { status: 'unavailable' };

export async function respondToInvitation(
  ctx: ServiceContext & Pick<Context, 'db'>,
  expertId: string,
  input: { invitationId: string; response: 'accept' | 'decline' },
): Promise<RespondResult> {
  await consumeRateLimit(ctx, RESPOND_LIMIT, [expertId]);
  checkRequestDeadline(ctx.deadline);
  return retryableTransaction(ctx.db, async (tx): Promise<RespondResult> => {
    const invitation = await lockOwnInvitation(tx, expertId, input.invitationId);
    if (invitation.status === 'accepted') {
      return input.response === 'accept'
        ? { status: 'accepted', jobs: await publishedJobs(tx, invitation.projectId) }
        : { status: 'unavailable' };
    }
    if (invitation.status === 'declined') {
      return input.response === 'decline' ? { status: 'declined' } : { status: 'unavailable' };
    }
    if (invitation.status !== 'pending') return { status: 'unavailable' };
    const [lapsed] = await tx
      .select({ lapsed: sql<boolean>`${projectInvitations.expiresAt} <= now()` })
      .from(projectInvitations)
      .where(eq(projectInvitations.id, invitation.id));
    if (lapsed?.lapsed === true) {
      await tx
        .update(projectInvitations)
        .set({ status: 'expired' })
        .where(eq(projectInvitations.id, invitation.id));
      return { status: 'expired' };
    }
    if (input.response === 'accept') {
      const [project] = await tx
        .select({ status: projects.status })
        .from(projects)
        .where(eq(projects.id, invitation.projectId))
        .for('share');
      if (project?.status !== 'active') return { status: 'unavailable' };
    }
    const status = input.response === 'accept' ? 'accepted' : 'declined';
    await tx
      .update(projectInvitations)
      .set({ status, respondedAt: sql`now()` })
      .where(eq(projectInvitations.id, invitation.id));
    await recordModuleEvent(tx, events, {
      actor: { id: expertId, role: 'expert' },
      type: status === 'accepted' ? 'project_invitation.accepted' : 'project_invitation.declined',
      subjectType: 'project_invitation',
      subjectId: invitation.id,
      expertId,
      payload: { projectId: invitation.projectId },
    });
    return status === 'accepted'
      ? { status, jobs: await publishedJobs(tx, invitation.projectId) }
      : { status };
  }).catch(rethrowDatabaseError);
}

async function publishedJobs(tx: Tx, projectId: string) {
  return tx
    .select({ id: jobs.id, title: jobs.title })
    .from(jobs)
    .where(and(eq(jobs.projectId, projectId), eq(jobs.status, 'published')))
    .orderBy(asc(jobs.title), asc(jobs.id));
}

/**
 * Ops view of one project's invitations, newest first, 50 at a time: who, what state, opened
 * or not, and how it was sent. Search matches the expert's name; `status` includes "expired".
 */
export async function readProjectInvitations(
  db: Db,
  input: {
    projectId: string;
    cursor?: string | undefined;
    limit?: number;
    search?: string | undefined;
    status?: string | undefined;
  },
) {
  const limit = clampLimit(input.limit);
  const search = input.search?.trim();
  const matching = and(
    eq(projectInvitations.projectId, input.projectId),
    search
      ? and(isNull(users.anonymizedAt), ilike(users.fullName, containsPattern(search)))
      : undefined,
    input.status ? sql`${statusSql} = ${input.status}` : undefined,
  );
  const rows = await db
    .select({
      pageKey: keysetKey(PROJECT_INVITATION_ORDER),
      id: projectInvitations.id,
      expertId: projectInvitations.expertId,
      expertName: users.fullName,
      status: statusSql,
      createdAt: projectInvitations.createdAt,
      respondedAt: projectInvitations.respondedAt,
      expiresAt: projectInvitations.expiresAt,
      kind: sql<
        string | null
      >`(SELECT e.payload->>'kind' FROM ${eventRows} e WHERE e.type = 'project_invitation.sent' AND e.subject_id = ${projectInvitations.id} LIMIT 1)`,
      opened: sql<boolean>`EXISTS (SELECT 1 FROM ${eventRows} e WHERE e.type = 'project_invitation.opened' AND e.subject_id = ${projectInvitations.id})`,
    })
    .from(projectInvitations)
    .innerJoin(users, eq(users.id, projectInvitations.expertId))
    .where(and(matching, keysetAfter(PROJECT_INVITATION_ORDER, input.cursor)))
    .orderBy(...keysetOrder(PROJECT_INVITATION_ORDER))
    .limit(limit + 1);
  const page = toPage(
    rows,
    limit,
    (row) => [row.pageKey, row.id],
    ({ pageKey: _key, ...row }) => row,
  );
  return {
    items: page.items,
    nextCursor: page.nextCursor,
    total:
      input.cursor === undefined
        ? await cappedCount(
            db,
            db
              .select({ one: sql`1` })
              .from(projectInvitations)
              .innerJoin(users, eq(users.id, projectInvitations.expertId))
              .where(matching),
          )
        : null,
  };
}
