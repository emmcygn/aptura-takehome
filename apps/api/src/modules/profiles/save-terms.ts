import { expertProfiles, profileFields, talentProfiles, type Tx } from '@aptura/db';
import { and, eq } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { coreTags, sharedTags, type ClaimField } from '../../talent/shared.js';
import type { SourcedTag } from '../../talent/types.js';
import { events } from './events.js';

/**
 * Saves one change to an expert's skills or domains. The caller must hold the
 * locks on the expert, their profile, Talent profile and this field, and must
 * already have checked that the change is allowed. It can't be in a savepoint.
 *
 * The core profile and the event are only written if what's shared changes, or
 * the core column does. So a private change leaves no trace anyone else can see.
 */
export async function saveTerms(
  tx: Tx,
  input: {
    expertId: string;
    field: ClaimField;
    /** The one term that may change. */
    tag: string;
    next: readonly SourcedTag[];
    /** What's saved now. `saved` is undefined if this field has no row. */
    before: { saved: unknown; column: readonly string[]; revision: number | undefined };
  },
): Promise<number> {
  const { expertId, field, tag, before } = input;
  const next = [...input.next];
  const revision = (before.revision ?? 0) + 1;
  if (before.revision === undefined) {
    await tx.insert(talentProfiles).values({ expertId, revision });
  } else {
    await tx.update(talentProfiles).set({ revision }).where(eq(talentProfiles.expertId, expertId));
  }

  // Compare what's really saved, not what we meant to save.
  const [row] =
    before.saved === undefined
      ? await tx
          .insert(profileFields)
          .values({ expertId, field, value: next, protected: true })
          .returning({ value: profileFields.value })
      : await tx
          .update(profileFields)
          .set({ value: next })
          .where(and(eq(profileFields.expertId, expertId), eq(profileFields.field, field)))
          .returning({ value: profileFields.value });
  if (row === undefined) throw new Error('The profile field was not saved');

  const column = coreTags(next);
  const names = (saved: unknown, core: readonly string[]) =>
    sharedTags(field, saved, core)
      .map(({ value }) => value)
      .sort();
  const sharedBefore = names(before.saved, before.column);
  const isShared = !isDeepStrictEqual(sharedBefore, names(row.value, column));
  if (!isShared && isDeepStrictEqual(column, before.column)) return revision;

  // If a term of unknown origin is now one the expert added, this writes the
  // same value. The event check still needs this row to be written.
  const [core] = await tx
    .update(expertProfiles)
    .set({ [field]: column })
    .where(eq(expertProfiles.userId, expertId))
    .returning({ skills: expertProfiles.skills, domains: expertProfiles.domains });
  if (core === undefined) throw new Error('The expert profile was not saved');
  const sharedAfter = names(row.value, core[field]);
  const changed = [
    ...sharedBefore.filter((value) => !sharedAfter.includes(value)),
    ...sharedAfter.filter((value) => !sharedBefore.includes(value)),
  ];
  if (changed.length === 0) return revision;
  if (changed.length > 1 || changed[0] !== tag) {
    throw new Error('A change to one term changed what is shared for another');
  }
  await recordModuleEvent(tx, events, {
    actor: { id: expertId, role: 'expert' },
    type: 'profile.shared_facts_changed',
    subjectType: 'expert_profile',
    subjectId: expertId,
    expertId,
    payload: { field },
  });
  return revision;
}
