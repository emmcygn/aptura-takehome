import { expertProfiles, files, profileFields, users } from '@aptura/db';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { defineEvents, withEventChecks } from '../../core/registry/define-events.js';
import { f } from '../../core/registry/fields.js';

export const events = withEventChecks(
  defineEvents({
    /**
     * The skills or domains that others can see have changed. Events are kept
     * for good, so this never says which term, or whether it was added or
     * removed. Private changes never save an event.
     */
    'profile.shared_facts_changed': {
      subjectType: 'expert_profile',
      payload: { field: f.enum(['skills', 'domains']) },
    },
    'profile.parsed': { subjectType: 'expert_profile', payload: { fileId: f.id() } },
  }),
  {
    /**
     * This transaction must have written both rows. An older write has another
     * `xmin`, and so does one in a savepoint, so both are refused. This can't
     * prove that what's shared changed: `saveTerms` checks that.
     */
    'profile.shared_facts_changed': async (tx, event, payload) => {
      const subject = event.subjectId.toLowerCase();
      if (
        event.actor?.role !== 'expert' ||
        event.actor.id.toLowerCase() !== subject ||
        event.expertId?.toLowerCase() !== subject
      )
        return false;
      const [profile] = await tx
        .select({ id: expertProfiles.userId })
        .from(expertProfiles)
        .innerJoin(profileFields, eq(profileFields.expertId, expertProfiles.userId))
        .innerJoin(users, eq(users.id, expertProfiles.userId))
        .where(
          and(
            eq(expertProfiles.userId, subject),
            eq(profileFields.field, payload.field),
            sql`${expertProfiles}.xmin = pg_current_xact_id()::xid`,
            sql`${profileFields}.xmin = pg_current_xact_id()::xid`,
            eq(users.role, 'expert'),
            eq(users.status, 'active'),
            isNull(users.anonymizedAt),
          ),
        );
      return profile !== undefined;
    },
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
