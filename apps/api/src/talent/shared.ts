import { isDeepStrictEqual } from 'node:util';
import { canonicalTag, isKnownTerm } from './taxonomy/index.js';
import {
  countsTowardsScore,
  profileFieldSchemas,
  type FactSource,
  type SourcedTag,
} from './types.js';

/*
 * Skills and domains that don't need a CV. Nothing here may import the parser,
 * or anything that reads a CV.
 */

export type ClaimField = 'skills' | 'domains';

declare const shared: unique symbol;
/** A term anyone with access can see or use. Only `sharedTags` makes these. */
export type SharedTag = SourcedTag & { readonly [shared]: true };

export const isRemoved = ({ source }: { source: FactSource }): boolean =>
  source.removedAt !== undefined;

/** A value we cannot trace. It never earns points. */
export const UNKNOWN_SOURCE: FactSource = {
  origin: 'unknown',
  parseId: null,
  checkedAt: null,
  confidence: null,
  strength: 'claimed',
  evidence: [],
};

const ENTERED: FactSource = { ...UNKNOWN_SOURCE, origin: 'expert' };

/**
 * The tags for the expert's core profile column: the ones that count, and ones
 * that were already there. Those never count, but the expert may have entered
 * them, so they're never lost. Claims from a CV are never in the column.
 */
export function coreTags(tags: readonly SourcedTag[]): string[] {
  return tags
    .filter(
      (tag) => countsTowardsScore(tag) || (tag.source.origin === 'unknown' && !isRemoved(tag)),
    )
    .map(({ value }) => value);
}

/**
 * The saved tags, unless the core column says something else. Then the column
 * is right, but we can't say where its tags came from. Removals are kept.
 * Use this before any change, and to read.
 */
export function currentTags(
  saved: readonly SourcedTag[] | undefined,
  column: readonly string[],
): { tags: SourcedTag[]; matches: boolean } {
  const matches =
    saved !== undefined && isDeepStrictEqual([...coreTags(saved)].sort(), [...column].sort());
  if (matches) return { tags: [...saved], matches };
  const removed = (saved ?? []).filter((tag) => isRemoved(tag) && !column.includes(tag.value));
  return {
    tags: [...column.map((value) => ({ value, source: UNKNOWN_SOURCE })), ...removed],
    matches,
  };
}

/** The saved terms, or null if they can't be trusted, for example if one is repeated. */
export function parseTags(field: ClaimField, saved: unknown): SourcedTag[] | null {
  const parsed = profileFieldSchemas[field].safeParse(saved);
  if (!parsed.success) return null;
  return new Set(parsed.data.map(({ value }) => value)).size === parsed.data.length
    ? parsed.data
    : null;
}

/**
 * The only way a skill or domain can reach ops, ranking, rules or search. It
 * returns a term only if we can prove the expert added it. If the saved terms
 * are missing or broken, or don't match the core column, it returns none.
 *
 * Nothing from a CV is shared yet, even if it's marked as confirmed. Terms of
 * unknown origin never are. Nothing else saved with a term is shared, such as
 * a date or the CV it was in.
 */
export function sharedTags(
  field: ClaimField,
  saved: unknown,
  column: readonly string[],
): SharedTag[] {
  const tags = parseTags(field, saved);
  if (tags === null || !currentTags(tags, column).matches) return [];
  const kind = field === 'skills' ? 'skill' : 'domain';
  return tags
    .filter(
      (tag) =>
        tag.source.origin === 'expert' &&
        !isRemoved(tag) &&
        isKnownTerm(tag.value, kind) &&
        canonicalTag(tag.value, kind) === tag.value,
    )
    .map(({ value }) => ({ value, source: ENTERED }) as unknown as SharedTag);
}
