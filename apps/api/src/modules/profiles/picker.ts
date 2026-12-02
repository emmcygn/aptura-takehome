import {
  expertProfiles,
  lockUserRows,
  profileFields,
  talentProfiles,
  users,
  type Tx,
} from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Context } from '../../context.js';
import { AppError } from '../../core/errors/app-error.js';
import { retryableTransaction } from '../../core/transaction.js';
import {
  currentTags,
  isRemoved,
  parseTags,
  sharedTags,
  UNKNOWN_SOURCE,
  type ClaimField,
  type SharedTag,
} from '../../talent/shared.js';
import { canonicalTag, isKnownTerm } from '../../talent/taxonomy/index.js';
import { profileFieldSchemas, type SourcedTag } from '../../talent/types.js';
import { saveTerms } from './save-terms.js';

/*
 * Skills and domains the expert adds themselves. Nothing here reads a CV, and
 * no saved fact from a CV is ever returned, even to the expert.
 */

type Deps = Pick<Context, 'db'>;

/** Everything on one page comes from one moment. Read only, so it takes no locks. */
const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export type TermChange = { expectedRevision: number; field: ClaimField; tag: string } & (
  { decision: 'add'; shown: 'none' | 'removed' | 'unknown' } | { decision: 'remove' }
);

export function staleState() {
  return new AppError({
    code: 'CONFLICT',
    reason: 'stale_state',
    message: 'Your profile has changed. Check the latest version, then decide again.',
  });
}

export function notFound() {
  return new AppError({
    code: 'NOT_FOUND',
    reason: 'not_found',
    message: 'This could not be found.',
  });
}

export function unknownTerm() {
  return new AppError({
    code: 'BAD_REQUEST',
    reason: 'unknown_term',
    message: 'Choose a skill or field from the list.',
  });
}

export function profileUnavailable() {
  return new AppError({
    code: 'SERVICE_UNAVAILABLE',
    reason: 'profile_unavailable',
    message: 'Your profile is temporarily unavailable. Please try again.',
  });
}

/** Checks the new list. Refuses one that's too long, which the expert can fix. */
export function checkTerms(field: ClaimField, next: readonly SourcedTag[]): SourcedTag[] {
  const checked = profileFieldSchemas[field].safeParse(next);
  if (checked.success) return checked.data;
  const isTooLong = checked.error.issues.some(
    ({ code, path }) => code === 'too_big' && path.length === 0,
  );
  if (!isTooLong) throw profileUnavailable();
  throw new AppError({
    code: 'CONFLICT',
    reason: 'too_many_terms',
    message: 'There are too many terms in this list. Remove one, then try again.',
  });
}

/**
 * Adds or removes one term. An exact repeat changes nothing. If the saved terms
 * and the core profile don't match, every change is refused, and nothing is
 * repaired. Seeded terms with no saved row aren't a mismatch: they're kept, but
 * we can't say where they came from.
 */
export function changeTerm({ db }: Deps, userId: string, input: TermChange) {
  return retryableTransaction(db, (tx) => changeTermInTx(tx, userId, input));
}

/** `changeTerm` in the caller's transaction, which must be READ COMMITTED and not a savepoint. */
export async function changeTermInTx(tx: Tx, userId: string, input: TermChange) {
  const expertId = userId.toLowerCase();
  const { field, tag } = input;
  // Lock order: the expert, their profile, Talent profile, then the field.
  const locked = (await lockUserRows(tx, [expertId], [])).get(expertId);
  if (locked?.role !== 'expert' || locked.anonymizedAt !== null) throw notFound();
  const [user] = await tx
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, expertId));
  if (user?.status !== 'active') throw notFound();
  const [core] = await tx
    .select({ skills: expertProfiles.skills, domains: expertProfiles.domains })
    .from(expertProfiles)
    .where(eq(expertProfiles.userId, expertId))
    .for('update');
  if (core === undefined) throw notFound();
  const [talent] = await tx
    .select({ revision: talentProfiles.revision })
    .from(talentProfiles)
    .where(eq(talentProfiles.expertId, expertId))
    .for('update');
  const [row] = await tx
    .select({ value: profileFields.value })
    .from(profileFields)
    .where(and(eq(profileFields.expertId, expertId), eq(profileFields.field, field)))
    .for('update');

  const saved = row === undefined ? undefined : parseTags(field, row.value);
  if (saved === null) throw profileUnavailable();
  const { tags, matches } = currentTags(saved, core[field]);
  if (saved !== undefined && !matches) throw staleState();
  const kind = field === 'skills' ? 'skill' : 'domain';
  if (!isKnownTerm(tag, kind) || canonicalTag(tag, kind) !== tag) throw unknownTerm();

  const revision = talent?.revision ?? 0;
  const target = tags.find(({ value }) => value === tag);
  const isEntered = target?.source.origin === 'expert';
  const done = (at: number) => ({
    revision: at,
    field,
    tag,
    state: input.decision === 'add' ? ('entered' as const) : ('removed' as const),
  });
  if (input.decision === 'remove' && !isEntered) throw staleState();
  if (isEntered && isRemoved(target) === (input.decision === 'remove')) return done(revision);
  if (revision !== input.expectedRevision) throw staleState();

  let updated: SourcedTag;
  if (input.decision === 'remove') {
    const [clock] = await tx.execute<{ now: string }>(
      sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
    );
    if (clock === undefined || target === undefined) throw new Error('Nothing to remove');
    updated = {
      value: tag,
      source: { ...target.source, checkedAt: null, removedAt: clock.now },
    };
  } else {
    // Never replace anything from a CV.
    if (target?.source.origin === 'cv') throw staleState();
    const shown = target === undefined ? 'none' : isEntered ? 'removed' : 'unknown';
    if (input.shown !== shown) throw staleState();
    updated = { value: tag, source: { ...UNKNOWN_SOURCE, origin: 'expert' } };
  }
  const next =
    target === undefined
      ? [...tags, updated]
      : tags.map((entry) => (entry === target ? updated : entry));
  return done(
    await saveTerms(tx, {
      expertId,
      field,
      tag,
      next: checkTerms(field, next),
      before: { saved: row?.value, column: core[field], revision: talent?.revision },
    }),
  );
}

async function readTerms(tx: Tx, expertId: string) {
  const [core] = await tx
    .select({
      name: users.fullName,
      erased: sql<boolean>`${users.anonymizedAt} IS NOT NULL`,
      skills: expertProfiles.skills,
      domains: expertProfiles.domains,
      revision: talentProfiles.revision,
    })
    .from(expertProfiles)
    .innerJoin(users, eq(users.id, expertProfiles.userId))
    .leftJoin(talentProfiles, eq(talentProfiles.expertId, expertProfiles.userId))
    .where(eq(expertProfiles.userId, expertId));
  if (core === undefined) throw notFound();
  const rows = await tx
    .select({ field: profileFields.field, value: profileFields.value })
    .from(profileFields)
    .where(
      and(
        eq(profileFields.expertId, expertId),
        inArray(profileFields.field, ['skills', 'domains']),
      ),
    );
  return { core, saved: new Map(rows.map(({ field, value }) => [field, value])) };
}

/** The expert's own terms, including ones they removed and ones of unknown origin. */
export function readMyTerms({ db }: Deps, expertId: string) {
  return db.transaction(async (tx) => {
    const { core, saved } = await readTerms(tx, expertId);
    if (core.erased) throw notFound();
    const own = (field: ClaimField): SourcedTag[] => {
      const tags = saved.has(field) ? parseTags(field, saved.get(field)) : undefined;
      return currentTags(tags ?? undefined, core[field])
        .tags.filter(({ source }) => source.origin !== 'cv')
        .map((tag) => ({ ...tag, source: { ...tag.source, evidence: [] } }));
    };
    const [skills, domains] = [own('skills'), own('domains')];
    const current = (tags: SourcedTag[]) => tags.filter((tag) => !isRemoved(tag));
    return {
      profile: {
        revision: core.revision ?? 0,
        values: { skills: current(skills), domains: current(domains) },
      },
      removed: { skills: skills.filter(isRemoved), domains: domains.filter(isRemoved) },
    };
  }, snapshot);
}

/** What ops can see. Nothing here may change because of something private. */
export function readSharedTerms({ db }: Deps, expertId: string) {
  return db.transaction(async (tx) => {
    const { core, saved } = await readTerms(tx, expertId);
    // Don't rely on the erasure hook: show nothing, even if a row was left behind.
    const read = (field: ClaimField): SharedTag[] =>
      core.erased ? [] : sharedTags(field, saved.get(field), core[field]);
    return {
      expert: { id: expertId, name: core.name, erased: core.erased },
      profile: { values: { skills: read('skills'), domains: read('domains') } },
    };
  }, snapshot);
}
