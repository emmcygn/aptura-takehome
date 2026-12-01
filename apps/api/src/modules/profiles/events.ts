import { expertProfiles, files } from '@aptura/db';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

export const events = withEventChecks(
  defineEvents({
    'profile.parsed': { subjectType: 'expert_profile', payload: { fileId: f.id() } },
  }),
  {
    'profile.parsed': async (tx, event, payload) => {
      if (event.actor !== null || event.expertId !== event.subjectId) return false;
      const [profile] = await tx
        .select({ id: expertProfiles.userId })
        .from(expertProfiles)
        .innerJoin(files, eq(files.id, expertProfiles.cvFileId))
        .where(
          and(
            eq(expertProfiles.userId, event.subjectId),
            eq(files.id, payload.fileId),
            eq(files.ownerUserId, event.subjectId),
            eq(files.kind, 'cv'),
            isNotNull(files.uploadedAt),
            isNull(files.deletedAt),
          ),
        );
      return profile !== undefined;
    },
  },
);
