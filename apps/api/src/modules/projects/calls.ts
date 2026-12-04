import { newId, projectCallInvitees, projectCalls, projects, users, type Db } from '@aptura/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Context } from '../../context.js';
import { sendTemplatedEmail } from '../../core/email/send-templated-email.js';
import { AppError } from '../../core/errors/app-error.js';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { expertProcedure, router } from '../../trpc.js';
import { events } from './events.js';
import { readProjectPipeline } from './pipeline.js';

type CallsContext = Pick<Context, 'db' | 'env'>;

export type CallKind = 'group' | 'one_to_one';
export type ScheduleCallInput = {
  projectId: string;
  kind: CallKind;
  title: string;
  startsAt: string;
  durationMinutes: number;
  joinUrl: string | null;
  expertIds: readonly string[];
};

const callUnavailable = () =>
  new AppError({ code: 'NOT_FOUND', reason: 'call_not_found', message: 'Call not found.' });

export function googleCalendarUrl(input: {
  title: string;
  startsAt: Date;
  durationMinutes: number;
  joinUrl: string | null;
}): string {
  const end = new Date(input.startsAt.getTime() + input.durationMinutes * 60_000);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: input.title,
    dates: `${calendarDate(input.startsAt)}/${calendarDate(end)}`,
    details:
      input.joinUrl === null ? 'The joining link will follow.' : `Join the call: ${input.joinUrl}`,
  });
  if (input.joinUrl !== null) params.set('location', input.joinUrl);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export function buildCallIcs(call: {
  id: string;
  title: string;
  startsAt: Date;
  durationMinutes: number;
  joinUrl: string | null;
  createdAt?: Date;
}): string {
  const end = new Date(call.startsAt.getTime() + call.durationMinutes * 60_000);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aptura//Project calls//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${escapeIcs(call.id)}@aptura`,
    `DTSTAMP:${calendarDate(call.createdAt ?? call.startsAt)}`,
    `DTSTART:${calendarDate(call.startsAt)}`,
    `DTEND:${calendarDate(end)}`,
    `SUMMARY:${escapeIcs(call.title)}`,
    `DESCRIPTION:${escapeIcs(
      call.joinUrl === null ? 'The joining link will follow.' : `Join the call: ${call.joinUrl}`,
    )}`,
    ...(call.joinUrl === null ? [] : [`URL:${escapeIcs(call.joinUrl)}`]),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.join('\r\n')}\r\n`;
}

export async function scheduleProjectCall(
  ctx: CallsContext,
  actorId: string,
  input: ScheduleCallInput,
) {
  const expertIds = [...new Set(input.expertIds)];
  if (input.kind === 'one_to_one' && expertIds.length !== 1) {
    throw new AppError({
      code: 'BAD_REQUEST',
      reason: 'one_to_one_invitees',
      message: 'Choose exactly one expert for a one-to-one call.',
    });
  }
  const pipeline = await readProjectPipeline(ctx.db, input.projectId);
  const linked = new Set(pipeline.cards.map(({ expertId }) => expertId));
  if (expertIds.some((id) => !linked.has(id))) {
    throw new AppError({
      code: 'CONFLICT',
      reason: 'invitees_changed',
      message: 'One of these experts is no longer on the project. Reload the board.',
    });
  }
  const people = new Map(
    (
      await (ctx.db as Db)
        .select({ id: users.id, name: users.fullName })
        .from(users)
        .where(inArray(users.id, expertIds))
    ).map((person) => [person.id, person.name]),
  );
  const startsAt = new Date(input.startsAt);
  return retryableTransaction(ctx.db, async (tx) => {
    const id = newId();
    await tx.insert(projectCalls).values({
      id,
      projectId: input.projectId,
      kind: input.kind,
      title: input.title,
      startsAt,
      durationMinutes: input.durationMinutes,
      joinUrl: input.joinUrl,
      createdBy: actorId,
    });
    if (expertIds.length > 0) {
      await tx
        .insert(projectCallInvitees)
        .values(expertIds.map((expertId) => ({ callId: id, expertId })));
    }
    await recordModuleEvent(tx, events, {
      actor: { id: actorId, role: 'ops' },
      type: 'project_call.scheduled',
      subjectType: 'project_call',
      subjectId: id,
      payload: { projectId: input.projectId, kind: input.kind, inviteeCount: expertIds.length },
    });

    const sent: string[] = [];
    const skipped: { expertId: string; reason: string }[] = [];
    const whenText = new Intl.DateTimeFormat('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
      timeZoneName: 'short',
    }).format(startsAt);
    const googleUrl = googleCalendarUrl({ ...input, startsAt });
    for (const expertId of expertIds) {
      const fullName = people.get(expertId);
      if (fullName === undefined) {
        skipped.push({ expertId, reason: 'This expert cannot be emailed.' });
        continue;
      }
      const result = await sendTemplatedEmail(tx, {
        to: { userId: expertId },
        template: 'expert.call_invite',
        vars: {
          firstName: fullName.trim().split(/\s+/)[0] ?? fullName,
          projectName: pipeline.project.name,
          title: input.title,
          whenText,
          ...(input.joinUrl === null ? {} : { joinUrl: input.joinUrl }),
          callUrl: `${ctx.env.EXPERT_APP_URL.replace(/\/$/, '')}/home#calls`,
          googleCalendarUrl: googleUrl,
        },
        dedupeKey: `project.call:${id}:${expertId}`,
      });
      if (result.blockedBy !== undefined) {
        skipped.push({ expertId, reason: 'This expert turned off reminder emails.' });
      } else if (!result.queued) {
        skipped.push({ expertId, reason: 'This expert cannot be emailed.' });
      } else {
        sent.push(expertId);
        await tx
          .update(projectCallInvitees)
          .set({ emailedAt: sql`now()` })
          .where(
            and(eq(projectCallInvitees.callId, id), eq(projectCallInvitees.expertId, expertId)),
          );
      }
    }
    return { callId: id, sent, skipped };
  });
}

export async function readProjectCalls(db: Db, projectId: string) {
  const calls = await db
    .select({
      id: projectCalls.id,
      kind: projectCalls.kind,
      title: projectCalls.title,
      startsAt: projectCalls.startsAt,
      durationMinutes: projectCalls.durationMinutes,
      joinUrl: projectCalls.joinUrl,
      createdAt: projectCalls.createdAt,
    })
    .from(projectCalls)
    .where(eq(projectCalls.projectId, projectId))
    .orderBy(asc(projectCalls.startsAt), asc(projectCalls.id));
  if (calls.length === 0) return { calls: [] };
  const invitees = await db
    .select({
      callId: projectCallInvitees.callId,
      expertId: projectCallInvitees.expertId,
      name: users.fullName,
      emailedAt: projectCallInvitees.emailedAt,
    })
    .from(projectCallInvitees)
    .innerJoin(users, eq(users.id, projectCallInvitees.expertId))
    .where(
      inArray(
        projectCallInvitees.callId,
        calls.map(({ id }) => id),
      ),
    );
  return {
    calls: calls.map((call) => ({
      ...call,
      invitees: invitees.filter(({ callId }) => callId === call.id),
    })),
  };
}

export async function readMyCalls(db: Db, expertId: string) {
  const calls = await db
    .select({
      id: projectCalls.id,
      projectId: projectCalls.projectId,
      projectName: projects.name,
      kind: projectCalls.kind,
      title: projectCalls.title,
      startsAt: projectCalls.startsAt,
      durationMinutes: projectCalls.durationMinutes,
      joinUrl: projectCalls.joinUrl,
    })
    .from(projectCallInvitees)
    .innerJoin(projectCalls, eq(projectCalls.id, projectCallInvitees.callId))
    .innerJoin(projects, eq(projects.id, projectCalls.projectId))
    .where(and(eq(projectCallInvitees.expertId, expertId), sql`${projectCalls.startsAt} >= now()`))
    .orderBy(asc(projectCalls.startsAt), asc(projectCalls.id));
  return {
    calls: calls.map((call) => ({
      ...call,
      googleCalendarUrl: googleCalendarUrl(call),
    })),
  };
}

export async function readMyCallIcs(db: Db, expertId: string, callId: string) {
  const [call] = await db
    .select({
      id: projectCalls.id,
      title: projectCalls.title,
      startsAt: projectCalls.startsAt,
      durationMinutes: projectCalls.durationMinutes,
      joinUrl: projectCalls.joinUrl,
      createdAt: projectCalls.createdAt,
    })
    .from(projectCallInvitees)
    .innerJoin(projectCalls, eq(projectCalls.id, projectCallInvitees.callId))
    .where(and(eq(projectCallInvitees.expertId, expertId), eq(projectCallInvitees.callId, callId)));
  if (call === undefined) throw callUnavailable();
  return {
    filename: `aptura-call-${call.id}.ics`,
    contentType: 'text/calendar; charset=utf-8',
    content: buildCallIcs(call),
  };
}

function calendarDate(value: Date): string {
  return value
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

function escapeIcs(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\n', '\\n')
    .replaceAll(',', '\\,')
    .replaceAll(';', '\\;');
}

/** Expert-only surface. Both procedures prove ownership through project_call_invitees. */
export const callsRouter = router({
  mine: expertProcedure.query(({ ctx }) => readMyCalls(ctx.db, ctx.user.id)),
  ics: expertProcedure
    .input(z.strictObject({ callId: z.uuid() }))
    .query(({ ctx, input }) => readMyCallIcs(ctx.db, ctx.user.id, input.callId)),
});
