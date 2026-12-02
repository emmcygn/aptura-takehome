import {
  cvParses,
  expertCvAttachments,
  expertProfiles,
  files,
  lockUserRows,
  profileFields,
  profileSuggestions,
  talentProfiles,
  type Tx,
} from '@aptura/db';
import { and, asc, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Context } from '../../../context.js';
import { requirePrivateReadAccess } from '../../../core/pipeline/private-reads.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { displayTerm } from '../../../talent/display.js';
import { currentTags, isRemoved, parseTags, UNKNOWN_SOURCE } from '../../../talent/shared.js';
import {
  coverageSchema,
  educationSchema,
  experienceSchema,
  headlineSchema,
  parsedProfileSchema,
  profileFieldSchemas,
  PROFILE_FIELDS,
  summarySchema,
  tagSchema,
  yearsSchema,
  type FactSource,
  type Parsed,
  type ParsedProfile,
  type ProfileField,
  type Sourced,
} from '../../../talent/types.js';
import {
  changeTermInTx,
  notFound,
  profileUnavailable,
  staleState,
  unknownTerm,
} from '../picker.js';
import { canonicalTag, isKnownTerm } from '../../../talent/taxonomy/index.js';
import { cvMode, isModelVersion } from './reader.js';

/*
 * The expert's private review of what was read from their CV. Nothing is on
 * their profile until they accept it, and only they can read or decide here.
 *
 * The database keeps one suggestion for each field, so each decision is about
 * a whole field. To keep only part of a list, the expert edits it.
 */

type Deps = Pick<Context, 'db' | 'env'>;
const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const editable = {
  headline: headlineSchema,
  summary: summarySchema,
  years_experience: yearsSchema,
  skills: z.array(tagSchema).min(1).max(60),
  domains: z.array(tagSchema).min(1).max(20),
  credentials: z.array(tagSchema).min(1).max(20),
  experience: z.array(experienceSchema).min(1).max(30),
  education: z.array(educationSchema).min(1).max(15),
} as const satisfies Record<ProfileField, z.ZodType>;

const edit = <F extends ProfileField>(field: F) =>
  z.strictObject({ field: z.literal(field), value: editable[field] });

export const decideInput = z
  .strictObject({
    suggestionId: z.uuid(),
    /** What the expert was looking at. Accept and Edit are refused if it has changed. */
    expectedRevision: z.int().nonnegative(),
    decision: z.enum(['accept', 'edit', 'reject']),
    /** Only for Edit. */
    edited: z
      .discriminatedUnion('field', [
        edit('headline'),
        edit('summary'),
        edit('years_experience'),
        edit('skills'),
        edit('domains'),
        edit('credentials'),
        edit('experience'),
        edit('education'),
      ])
      .optional(),
  })
  .refine(({ decision, edited }) => (decision === 'edit') === (edited !== undefined), 'edited');
export type DecideInput = z.infer<typeof decideInput>;

/** Always a list, so one value and many values work the same way. */
function parsedItems(profile: ParsedProfile, field: ProfileField): Parsed<unknown>[] {
  const value = profile[field === 'years_experience' ? 'yearsExperience' : field];
  return value === null ? [] : Array.isArray(value) ? value : [value];
}

const parseResult = (saved: unknown): ParsedProfile => {
  const parsed = parsedProfileSchema.safeParse(saved);
  if (!parsed.success) throw profileUnavailable();
  return parsed.data;
};

/** What the page shows. Nothing private unless `state` is `ready`. */
export type CvReview = {
  state:
    | 'off'
    | 'no_cv'
    | 'not_read'
    | 'waiting'
    | 'unreadable'
    | 'failed'
    | 'out_of_date'
    | 'no_suggestions'
    | 'ready';
  /** Why it can't be read, or why it failed. */
  reason: (typeof cvParses.$inferSelect)['failureCode'];
  isDemo: boolean;
  /** Some pages had no text we could read. */
  isPartial: boolean;
  revision: number;
  suggestions: {
    id: string;
    field: ProfileField;
    status: 'open' | 'kept' | 'replaced' | 'added';
    /** `label` only says how to show a skill or field. Decisions use `value`. */
    items: { value: unknown; quote: string; label?: string }[];
  }[];
};

const UNREADABLE: ReadonlySet<CvReview['reason']> = new Set([
  'no_text',
  'encrypted',
  'corrupt',
  'type_mismatch',
  'too_large',
  'too_many_pages',
]);

/** How long a newly added CV can wait before its first attempt starts. */
const START_MINUTES = 15;

export function readCvReview({ db, env }: Deps, userId: string): Promise<CvReview> {
  const expertId = userId.toLowerCase();
  const empty = (state: CvReview['state'], over: Partial<CvReview> = {}): CvReview => ({
    state,
    reason: null,
    isDemo: false,
    isPartial: false,
    revision: 0,
    suggestions: [],
    ...over,
  });
  return db.transaction(async (tx): Promise<CvReview> => {
    await requirePrivateReadAccess(tx, expertId);
    // Turning it off also hides what was already read.
    if (cvMode(env) === null) return empty('off');
    const [current] = await tx
      .select({
        fileId: files.id,
        isRecent: sql<boolean>`${expertCvAttachments.firstAttachedAt}
          > now() - make_interval(mins => ${START_MINUTES})`,
      })
      .from(expertProfiles)
      .innerJoin(
        files,
        and(
          eq(files.id, expertProfiles.cvFileId),
          eq(files.ownerUserId, expertProfiles.userId),
          eq(files.kind, 'cv'),
          isNull(files.deletedAt),
        ),
      )
      .innerJoin(
        expertCvAttachments,
        and(
          eq(expertCvAttachments.expertId, expertProfiles.userId),
          eq(expertCvAttachments.fileId, files.id),
        ),
      )
      .where(eq(expertProfiles.userId, expertId));
    if (current === undefined) return empty('no_cv');
    const [newest] = await tx
      .select({ id: cvParses.id, fileId: cvParses.fileId })
      .from(cvParses)
      .where(eq(cvParses.expertId, expertId))
      .orderBy(desc(cvParses.uploadOrder))
      .limit(1);
    if (newest?.fileId !== current.fileId) {
      if (newest !== undefined) return empty('out_of_date');
      return empty(current.isRecent ? 'waiting' : 'not_read');
    }
    // Only read private columns once we know this is the newest CV.
    const [parse] = await tx.select().from(cvParses).where(eq(cvParses.id, newest.id));
    if (parse === undefined) return empty('waiting');
    if (parse.status === 'queued' || parse.status === 'processing') return empty('waiting');
    if (parse.status === 'failed') {
      const reason = parse.failureCode;
      return empty(UNREADABLE.has(reason) ? 'unreadable' : 'failed', { reason });
    }
    if (parse.status !== 'ready') return empty('out_of_date');

    const isDemo = parse.parserVersion === null || !isModelVersion(parse.parserVersion);
    const coverage = coverageSchema.safeParse(parse.coverage);
    const isPartial = !coverage.success || coverage.data.partial;
    const profile = parseResult(parse.result);
    const rows = await tx
      .select({
        id: profileSuggestions.id,
        field: profileSuggestions.field,
        status: profileSuggestions.status,
      })
      .from(profileSuggestions)
      .where(
        and(eq(profileSuggestions.expertId, expertId), eq(profileSuggestions.parseId, parse.id)),
      )
      .orderBy(asc(profileSuggestions.id));
    if (rows.length === 0) return empty('no_suggestions', { isDemo, isPartial });
    const [talent] = await tx
      .select({ revision: talentProfiles.revision })
      .from(talentProfiles)
      .where(eq(talentProfiles.expertId, expertId));
    const suggestions = rows.flatMap(({ id, field, status }) =>
      status === 'superseded'
        ? []
        : [
            {
              id,
              field,
              status,
              items: parsedItems(profile, field).map(({ value, evidence }) => ({
                value,
                quote: evidence[0]?.quote ?? '',
                ...((field === 'skills' || field === 'domains') && typeof value === 'string'
                  ? { label: displayTerm(value) }
                  : {}),
              })),
            },
          ],
    );
    suggestions.sort((a, b) => PROFILE_FIELDS.indexOf(a.field) - PROFILE_FIELDS.indexOf(b.field));
    return empty('ready', { isDemo, isPartial, revision: talent?.revision ?? 0, suggestions });
  }, snapshot);
}

/** Adds one skill or field as the expert's own, by the same rules as the picker. */
async function addOwnTerm(tx: Tx, expertId: string, field: 'skills' | 'domains', tag: string) {
  const [core] = await tx
    .select({
      skills: expertProfiles.skills,
      domains: expertProfiles.domains,
      revision: talentProfiles.revision,
    })
    .from(expertProfiles)
    .leftJoin(talentProfiles, eq(talentProfiles.expertId, expertProfiles.userId))
    .where(eq(expertProfiles.userId, expertId));
  if (core === undefined) throw notFound();
  const [row] = await tx
    .select({ value: profileFields.value })
    .from(profileFields)
    .where(and(eq(profileFields.expertId, expertId), eq(profileFields.field, field)));
  const saved = row === undefined ? undefined : parseTags(field, row.value);
  if (saved === null) throw profileUnavailable();
  const found = currentTags(saved, core[field]).tags.find(({ value }) => value === tag);
  const shown =
    found === undefined
      ? 'none'
      : found.source.origin === 'expert' && isRemoved(found)
        ? 'removed'
        : 'unknown';
  await changeTermInTx(tx, expertId, {
    field,
    tag,
    decision: 'add',
    shown,
    expectedRevision: core.revision ?? 0,
  });
}

type OtherField = Exclude<ProfileField, 'skills' | 'domains'>;
const isList = (field: OtherField) =>
  field === 'credentials' || field === 'experience' || field === 'education';

/** Saves the other fields. Nothing that ranks, searches or shows experts to ops reads them. */
async function saveOther(
  tx: Tx,
  expertId: string,
  field: OtherField,
  items: Sourced<unknown>[],
  parseId: string | null,
): Promise<'added' | 'replaced'> {
  const where = and(eq(profileFields.expertId, expertId), eq(profileFields.field, field));
  const [row] = await tx.select({ value: profileFields.value }).from(profileFields).where(where);
  let saved: Sourced<unknown>[] = [];
  if (row !== undefined) {
    const parsed = profileFieldSchemas[field].safeParse(row.value);
    if (!parsed.success) throw profileUnavailable();
    saved = parsed.data === null ? [] : Array.isArray(parsed.data) ? parsed.data : [parsed.data];
  }
  const isSame = (a: Sourced<unknown>, b: Sourced<unknown>) => isDeepStrictEqual(a.value, b.value);
  const next = isList(field)
    ? [...saved.filter((old) => !items.some((item) => isSame(old, item))), ...items]
    : items[0];
  const checked = profileFieldSchemas[field].safeParse(next);
  if (!checked.success || checked.data === null) throw profileUnavailable();
  const change = { value: checked.data, protected: true, sourceParseId: parseId };
  const [talent] = await tx
    .select({ revision: talentProfiles.revision })
    .from(talentProfiles)
    .where(eq(talentProfiles.expertId, expertId));
  if (talent === undefined) {
    await tx.insert(talentProfiles).values({ expertId, revision: 1 });
  } else {
    await tx
      .update(talentProfiles)
      .set({ revision: talent.revision + 1 })
      .where(eq(talentProfiles.expertId, expertId));
  }
  if (row === undefined) await tx.insert(profileFields).values({ expertId, field, ...change });
  else await tx.update(profileFields).set(change).where(where);
  return !isList(field) && saved.length > 0 ? 'replaced' : 'added';
}

/**
 * Decides one suggestion. The first decision counts. Any repeat changes
 * nothing and returns what's saved, so a page that isn't sure can check first.
 */
export function decideSuggestion({ db, env }: Deps, userId: string, input: DecideInput) {
  const expertId = userId.toLowerCase();
  return retryableTransaction(db, async (tx) => {
    // Lock order: the expert, their profile and file, then their Talent
    // profile, parse, field and suggestion. Find the parse first, without locks.
    const owner = (await lockUserRows(tx, [expertId], [])).get(expertId);
    if (owner?.role !== 'expert') throw notFound();
    const [core] = await tx
      .select({ cvFileId: expertProfiles.cvFileId })
      .from(expertProfiles)
      .where(eq(expertProfiles.userId, expertId))
      .for('update');
    if (core === undefined) throw notFound();
    // The locks are held, so this can't change before we save.
    await requirePrivateReadAccess(tx, expertId);
    if (cvMode(env) === null) throw notFound();
    const mine = and(
      eq(profileSuggestions.id, input.suggestionId),
      eq(profileSuggestions.expertId, expertId),
    );
    const [target] = await tx
      .select({ parseId: profileSuggestions.parseId, field: profileSuggestions.field })
      .from(profileSuggestions)
      .where(mine);
    if (target === undefined) throw notFound();
    const { parseId, field } = target;
    const [file] =
      core.cvFileId === null
        ? []
        : await tx
            .select({ id: files.id })
            .from(files)
            .where(
              and(
                eq(files.id, core.cvFileId),
                eq(files.ownerUserId, expertId),
                eq(files.kind, 'cv'),
                isNotNull(files.checkedAt),
                isNull(files.deletedAt),
              ),
            )
            .for('share');
    const [talent] = await tx
      .select({ revision: talentProfiles.revision })
      .from(talentProfiles)
      .where(eq(talentProfiles.expertId, expertId))
      .for('update');
    const [parse] = await tx
      .select({ fileId: cvParses.fileId, status: cvParses.status, result: cvParses.result })
      .from(cvParses)
      .where(and(eq(cvParses.id, parseId), eq(cvParses.expertId, expertId)))
      .for('update');
    await tx
      .select({ field: profileFields.field })
      .from(profileFields)
      .where(and(eq(profileFields.expertId, expertId), eq(profileFields.field, field)))
      .for('update');
    const [suggestion] = await tx
      .select({ status: profileSuggestions.status })
      .from(profileSuggestions)
      .where(mine)
      .for('update');
    if (suggestion === undefined || parse === undefined) throw notFound();

    if (suggestion.status !== 'open') {
      return { suggestionId: input.suggestionId, status: suggestion.status, changed: false };
    }
    if (file === undefined || parse.status !== 'ready' || parse.fileId !== file.id) {
      throw staleState();
    }

    let status: 'kept' | 'added' | 'replaced';
    if (input.decision === 'reject') {
      status = 'kept';
    } else {
      if ((talent?.revision ?? 0) !== input.expectedRevision) throw staleState();
      const { edited } = input;
      if (edited !== undefined && edited.field !== field) throw staleState();
      const items = parsedItems(parseResult(parse.result), field);
      const values: unknown[] =
        edited === undefined
          ? items.map(({ value }) => value)
          : Array.isArray(edited.value)
            ? edited.value
            : [edited.value];
      if (values.length === 0) throw staleState();

      if (field === 'skills' || field === 'domains') {
        // Accepting a term makes it the expert's own, as if they'd added it
        // themselves. Its quote stays with the CV, and isn't saved as proof.
        const kind = field === 'skills' ? 'skill' : 'domain';
        const tags = new Set(z.array(tagSchema).parse(values));
        for (const tag of tags) {
          if (!isKnownTerm(tag, kind) || canonicalTag(tag, kind) !== tag) throw unknownTerm();
        }
        for (const tag of tags) await addOwnTerm(tx, expertId, field, tag);
        status = 'added';
      } else {
        const [clock] = await tx.execute<{ now: string }>(
          sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now`,
        );
        if (clock === undefined) throw new Error('No database time');
        const source = (item: Parsed<unknown>): FactSource => ({
          origin: 'cv',
          parseId,
          checkedAt: clock.now,
          confidence: null,
          strength: item.strength,
          evidence: item.evidence,
        });
        // An edited value is the expert's own statement, so it has no quote.
        const facts: Sourced<unknown>[] =
          edited === undefined
            ? items.map((item) => ({ value: item.value, source: source(item) }))
            : values.map((value) => ({ value, source: { ...UNKNOWN_SOURCE, origin: 'expert' } }));
        status = await saveOther(tx, expertId, field, facts, edited === undefined ? parseId : null);
      }
    }
    await tx
      .update(profileSuggestions)
      .set({ status, decidedAt: sql`clock_timestamp()` })
      .where(mine);
    return { suggestionId: input.suggestionId, status, changed: true };
  });
}
