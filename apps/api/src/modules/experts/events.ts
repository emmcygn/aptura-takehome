import { expertCvAttachments, expertProfiles } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

export const events = withEventChecks(
  defineEvents({
    'expert.cv_attached': { subjectType: 'expert_profile', payload: { fileId: f.id() } },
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
  },
);
