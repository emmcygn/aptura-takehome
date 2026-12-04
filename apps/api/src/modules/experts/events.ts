import { events as eventRows, expertCvAttachments, expertProfiles, notes } from '@aptura/db';
import { POOL_STATUSES, REMOVAL_REASONS } from '@aptura/db/enums';
import { and, eq, sql } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

export const events = withEventChecks(
  defineEvents({
    'expert.cv_attached': { subjectType: 'expert_profile', payload: { fileId: f.id() } },
    'expert.details_updated': {
      subjectType: 'expert_profile',
      payload: { firstCompletion: f.boolean() },
    },
    'expert.welcome_dismissed': { subjectType: 'expert_profile', payload: {} },
    'expert.pool_status_changed': {
      subjectType: 'expert_profile',
      payload: {
        from: f.enum(POOL_STATUSES),
        to: f.enum(POOL_STATUSES),
        reason: f.enum(REMOVAL_REASONS),
      },
    },
    'note.created': { subjectType: 'note', payload: {} },
  }),
  {
    'expert.cv_attached': async (tx, event, { fileId }) => {
      if (
        event.actor?.role !== 'expert' ||
        event.actor.id !== event.subjectId ||
        event.expertId !== event.subjectId
      )
        return false;
      const [current] = await tx
        .select({ fileId: expertCvAttachments.fileId })
        .from(expertCvAttachments)
        .innerJoin(
          expertProfiles,
          and(
            eq(expertProfiles.userId, expertCvAttachments.expertId),
            eq(expertProfiles.cvFileId, expertCvAttachments.fileId),
          ),
        )
        .where(
          and(
            eq(expertCvAttachments.expertId, event.subjectId),
            eq(expertCvAttachments.fileId, fileId),
          ),
        );
      return current !== undefined;
    },
    'expert.details_updated': async (tx, event, { firstCompletion }) => {
      if (
        event.actor?.role !== 'expert' ||
        event.actor.id !== event.subjectId ||
        event.expertId !== event.subjectId
      )
        return false;
      const [profile] = await tx
        .select({ completedAt: expertProfiles.detailsCompletedAt })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, event.subjectId));
      if (profile?.completedAt == null) return false;
      if (!firstCompletion) return true;
      // Completion is recorded once. An earlier event means this one is not the first.
      const [earlier] = await tx
        .select({ id: eventRows.id })
        .from(eventRows)
        .where(
          and(
            eq(eventRows.subjectId, event.subjectId),
            eq(eventRows.type, 'expert.details_updated'),
            sql`${eventRows.payload}->>'firstCompletion' = 'true'`,
          ),
        );
      return earlier === undefined;
    },
    'expert.welcome_dismissed': async (_tx, event) =>
      event.actor?.role === 'expert' &&
      event.actor.id === event.subjectId &&
      event.expertId === event.subjectId,
    'expert.pool_status_changed': async (tx, event, { to }) => {
      if (event.actor?.role !== 'ops' || event.expertId !== event.subjectId) return false;
      const [profile] = await tx
        .select({ status: expertProfiles.poolStatus })
        .from(expertProfiles)
        .where(eq(expertProfiles.userId, event.subjectId));
      return profile?.status === to;
    },
    'note.created': async (tx, event) => {
      if (event.actor?.role !== 'ops' || event.expertId === undefined) return false;
      const [note] = await tx
        .select({ expertId: notes.expertId, authorId: notes.authorUserId })
        .from(notes)
        .where(eq(notes.id, event.subjectId));
      return note?.expertId === event.expertId && note.authorId === event.actor.id;
    },
  },
);
