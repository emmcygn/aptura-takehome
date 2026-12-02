import {
  lockExpertsForPersonalData,
  prospectMerges,
  prospectReviewPairs,
  prospects,
  prospectSourceRecords,
  prospectSources,
  type Db,
  type ProspectMergeRule,
  type ProspectSourceKind,
  type ProspectStatus,
  type Tx,
} from '@aptura/db';
import {
  combineProfiles,
  matchProfiles,
  normalizeEmail,
  normalizeLinkedin,
  normalizeName,
  normalizeNpi,
  normalizeOrcid,
  normalizeOrg,
  normalizePhone,
  normalizeTitle,
  SOURCE_RANK,
  survivorship,
  type MatchProfile,
} from '@aptura/domain';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { recordModuleEvent } from '../../core/events/record-event.js';
import { retryableTransaction } from '../../core/transaction.js';
import { events } from './events.js';

/** One person as a list gives them. Only the name is required. */
export interface ImportRow {
  sourceKey: string;
  fullName: string;
  email?: string | null;
  linkedin?: string | null;
  npi?: string | null;
  orcid?: string | null;
  phone?: string | null;
  employer?: string | null;
  title?: string | null;
  domains?: readonly string[];
  /** The intake gateway's richer fields (job history, consent, provenance), saved under `raw.intake`. */
  extra?: Readonly<Record<string, unknown>>;
}

/** Serializes merges: the dedup job and ops' manual merges never interleave. */
export const MERGE_LOCK = 724_031_117;

const STATUS_ORDER: Record<ProspectStatus, number> = {
  new: 0,
  contacted: 1,
  replied: 2,
  converted: 3,
  do_not_contact: 4,
};

export function normalizeDomains(values: readonly string[] | undefined): string[] {
  return [
    ...new Set(
      (values ?? [])
        .map((value) => value.trim().toLowerCase().replace(/\s+/g, ' '))
        .filter((value) => value.length > 0 && value.length <= 60),
    ),
  ].sort();
}

const clean = (value: string | null | undefined, max = 200) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

export async function createSource(
  tx: Tx,
  input: { kind: ProspectSourceKind; label: string; createdBy: string | null },
): Promise<string> {
  const [row] = await tx
    .insert(prospectSources)
    .values({
      kind: input.kind,
      label: input.label.trim().slice(0, 200),
      createdBy: input.createdBy,
    })
    .returning({ id: prospectSources.id });
  if (row === undefined) throw new Error('source insert returned no row');
  return row.id;
}

/**
 * Saves each row once and gives it a brand-new prospect, so a person has a
 * stable ID the moment any source sees them. The dedup job merges later.
 * A row already saved for this source is skipped.
 */
export async function importRecords(
  tx: Tx,
  input: { sourceId: string; rows: readonly ImportRow[]; actor: { id: string } | null },
): Promise<{ created: number; skipped: number }> {
  let created = 0;
  for (const row of input.rows) {
    const [existing] = await tx
      .select({ id: prospectSourceRecords.id })
      .from(prospectSourceRecords)
      .where(
        and(
          eq(prospectSourceRecords.sourceId, input.sourceId),
          eq(prospectSourceRecords.sourceKey, row.sourceKey),
        ),
      );
    if (existing !== undefined) continue;
    const domains = normalizeDomains(row.domains);
    const raw = {
      fullName: clean(row.fullName),
      email: clean(row.email, 254),
      linkedin: clean(row.linkedin),
      npi: clean(row.npi, 40),
      orcid: clean(row.orcid, 60),
      phone: clean(row.phone, 40),
      employer: clean(row.employer),
      title: clean(row.title),
      domains,
      ...(row.extra === undefined ? {} : { intake: row.extra }),
    };
    const email = normalizeEmail(row.email);
    const title = clean(row.title);
    const headline = title && raw.employer ? `${title}, ${raw.employer}` : (title ?? raw.employer);
    const [person] = await tx
      .insert(prospects)
      .values({
        displayName: raw.fullName ?? 'Unnamed prospect',
        primaryEmail: email,
        headline,
        domains,
      })
      .returning({ id: prospects.id });
    if (person === undefined) throw new Error('prospect insert returned no row');
    await insertRecord(tx, {
      sourceId: input.sourceId,
      sourceKey: row.sourceKey,
      raw,
      emailNorm: email,
      linkedinSlug: normalizeLinkedin(row.linkedin),
      npi: normalizeNpi(row.npi),
      orcid: normalizeOrcid(row.orcid),
      phoneE164: normalizePhone(row.phone),
      fullNameNorm: normalizeName(row.fullName),
      employerNorm: normalizeOrg(row.employer),
      title: normalizeTitle(row.title),
      domains,
      personId: person.id,
    });
    created += 1;
  }
  await recordModuleEvent(tx, events, {
    actor: input.actor === null ? null : { id: input.actor.id, role: 'ops' },
    type: 'prospect_source.imported',
    subjectType: 'prospect_source',
    subjectId: input.sourceId,
    payload: { recordCount: input.rows.length, createdCount: created },
  });
  return { created, skipped: input.rows.length - created };
}

/** The one writer of source records. Rows are never updated except by erasure. */
async function insertRecord(tx: Tx, values: typeof prospectSourceRecords.$inferInsert) {
  await tx.insert(prospectSourceRecords).values(values);
}

// ---------------------------------------------------------------------------
// Reading clusters

/** Follows `merged_into` to the surviving prospect. Chains are kept one level deep. */
export async function resolveRoot(tx: Tx | Db, prospectId: string): Promise<string | undefined> {
  let current = prospectId;
  for (let hop = 0; hop < 10; hop += 1) {
    const [row] = await tx
      .select({ mergedInto: prospects.mergedInto })
      .from(prospects)
      .where(eq(prospects.id, current));
    if (row === undefined) return undefined;
    if (row.mergedInto === null) return current;
    current = row.mergedInto;
  }
  throw new Error('prospect merge chain is too long');
}

/** The root and every prospect merged into it. */
export async function clusterIds(tx: Tx | Db, rootId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: prospects.id })
    .from(prospects)
    .where(or(eq(prospects.id, rootId), eq(prospects.mergedInto, rootId)));
  return rows.map(({ id }) => id).sort();
}

export async function clusterRecords(tx: Tx | Db, rootId: string) {
  const ids = await clusterIds(tx, rootId);
  return tx
    .select({
      record: prospectSourceRecords,
      sourceKind: prospectSources.kind,
      sourceLabel: prospectSources.label,
    })
    .from(prospectSourceRecords)
    .innerJoin(prospectSources, eq(prospectSources.id, prospectSourceRecords.sourceId))
    .where(inArray(prospectSourceRecords.personId, ids))
    .orderBy(asc(prospectSourceRecords.createdAt), asc(prospectSourceRecords.id));
}

async function profileOf(tx: Tx, rootId: string): Promise<MatchProfile> {
  const rows = await clusterRecords(tx, rootId);
  const list = (pick: (record: (typeof rows)[number]['record']) => string | null) => [
    ...new Set(rows.map(({ record }) => pick(record)).filter((value) => value !== null)),
  ];
  return {
    emails: list((record) => record.emailNorm?.toLowerCase() ?? null),
    linkedinSlugs: list((record) => record.linkedinSlug),
    npis: list((record) => record.npi),
    orcids: list((record) => record.orcid),
    phones: list((record) => record.phoneE164),
    names: list((record) => record.fullNameNorm),
    employers: list((record) => record.employerNorm),
    titles: list((record) => record.title),
    domains: [...new Set(rows.flatMap(({ record }) => record.domains))],
  };
}

/** Recomputes a root's golden fields from all its records: best source first, newest among equals. */
export async function refreshGolden(tx: Tx, rootId: string): Promise<void> {
  const [root] = await tx
    .select({ erasedAt: prospects.erasedAt })
    .from(prospects)
    .where(eq(prospects.id, rootId));
  if (root === undefined || root.erasedAt !== null) return;
  const rows = await clusterRecords(tx, rootId);
  if (rows.length === 0) return;
  const raw = (value: unknown, key: string) => {
    const field = (value as Record<string, unknown>)[key];
    return typeof field === 'string' && field.length > 0 ? field : null;
  };
  const golden = survivorship(
    rows.map(({ record, sourceKind }) => ({
      rank: SOURCE_RANK[sourceKind],
      createdAt: record.createdAt,
      fullName: raw(record.raw, 'fullName'),
      email: record.emailNorm?.toLowerCase() ?? null,
      title: raw(record.raw, 'title'),
      employer: raw(record.raw, 'employer'),
      domains: record.domains,
    })),
  );
  await tx
    .update(prospects)
    .set({
      displayName: golden.displayName.slice(0, 200),
      primaryEmail: golden.primaryEmail,
      headline: golden.headline,
      domains: golden.domains,
    })
    .where(eq(prospects.id, rootId));
}

// ---------------------------------------------------------------------------
// Merging

type ProspectRow = typeof prospects.$inferSelect;

/** The converted one survives; otherwise the one seen first, so the older ID stays stable. */
function pickSurvivor(a: ProspectRow, b: ProspectRow): [ProspectRow, ProspectRow] | undefined {
  if (a.expertUserId !== null && b.expertUserId !== null) return undefined;
  if (a.expertUserId !== null) return [a, b];
  if (b.expertUserId !== null) return [b, a];
  const order =
    a.firstSeenAt.getTime() - b.firstSeenAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return order <= 0 ? [a, b] : [b, a];
}

/**
 * Merges two live prospects. The loser keeps its row and ID with `merged_into`
 * set, and anything merged into it moves to the survivor, so every chain stays
 * one level deep. Returns the survivor, or undefined when nothing changed.
 * Callers hold MERGE_LOCK.
 */
async function mergePair(
  tx: Tx,
  input: {
    aId: string;
    bId: string;
    rule: ProspectMergeRule;
    score: number;
    actorUserId: string | null;
  },
): Promise<string | undefined> {
  const rows = await tx
    .select()
    .from(prospects)
    .where(inArray(prospects.id, [input.aId, input.bId]))
    .orderBy(asc(prospects.id))
    .for('update');
  const a = rows.find(({ id }) => id === input.aId);
  const b = rows.find(({ id }) => id === input.bId);
  if (a === undefined || b === undefined || a.id === b.id) return undefined;
  if (a.mergedInto !== null || b.mergedInto !== null) return undefined;
  if (a.erasedAt !== null || b.erasedAt !== null) return undefined;
  const pair = pickSurvivor(a, b);
  if (pair === undefined) return undefined;
  const [survivor, loser] = pair;
  await tx
    .update(prospects)
    .set({ mergedInto: survivor.id })
    .where(or(eq(prospects.id, loser.id), eq(prospects.mergedInto, loser.id)));
  await tx.insert(prospectMerges).values({
    fromId: loser.id,
    toId: survivor.id,
    rule: input.rule,
    score: Math.round(input.score * 10_000) / 10_000,
    actorUserId: input.actorUserId,
  });
  const status =
    survivor.status !== 'converted' && STATUS_ORDER[loser.status] > STATUS_ORDER[survivor.status]
      ? loser.status
      : survivor.status;
  await tx
    .update(prospects)
    .set({
      status,
      dedupCheckedAt: null,
      firstSeenAt: a.firstSeenAt < b.firstSeenAt ? a.firstSeenAt : b.firstSeenAt,
    })
    .where(eq(prospects.id, survivor.id));
  await refreshGolden(tx, survivor.id);
  // A queued pair whose two sides are now one person needs no review.
  await tx.execute(sql`
    UPDATE ${prospectReviewPairs} AS rp
    SET status = 'merged', decided_at = now(), decided_by = ${input.actorUserId}
    FROM ${prospects} AS pa, ${prospects} AS pb
    WHERE rp.status = 'open' AND pa.id = rp.prospect_a AND pb.id = rp.prospect_b
      AND coalesce(pa.merged_into, pa.id) = coalesce(pb.merged_into, pb.id)`);
  await recordModuleEvent(tx, events, {
    actor: input.actorUserId === null ? null : { id: input.actorUserId, role: 'ops' },
    type: 'prospect.merged',
    subjectType: 'prospect',
    subjectId: loser.id,
    payload: { intoId: survivor.id, rule: input.rule, automatic: input.actorUserId === null },
  });
  return survivor.id;
}

/** Live prospects that share an exact key with the root, or whose name is trigram-similar. */
async function candidateRoots(tx: Tx, rootId: string): Promise<string[]> {
  const ids = await clusterIds(tx, rootId);
  const rows = await tx.execute<{ root: string }>(sql`
    SELECT DISTINCT coalesce(p.merged_into, p.id) AS root
    FROM ${prospectSourceRecords} mine
    JOIN ${prospectSourceRecords} r ON r.person_id <> mine.person_id AND (
      r.email_norm = mine.email_norm
      OR r.linkedin_slug = mine.linkedin_slug
      OR r.npi = mine.npi
      OR r.orcid = mine.orcid
      OR r.phone_e164 = mine.phone_e164
      OR r.full_name_norm % mine.full_name_norm)
    JOIN ${prospects} p ON p.id = r.person_id
    WHERE mine.person_id IN (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    ORDER BY 1`);
  const roots = rows.map(({ root }) => root).filter((root) => !ids.includes(root));
  if (roots.length === 0) return [];
  const live = await tx
    .select({ id: prospects.id })
    .from(prospects)
    .where(
      and(inArray(prospects.id, roots), isNull(prospects.mergedInto), isNull(prospects.erasedAt)),
    );
  return live.map(({ id }) => id).sort();
}

async function queueReview(tx: Tx, x: string, y: string, score: number) {
  const [prospectA, prospectB] = x < y ? [x, y] : [y, x];
  await tx
    .insert(prospectReviewPairs)
    .values({ prospectA, prospectB, score: Math.round(score * 10_000) / 10_000 })
    .onConflictDoNothing();
}

export interface ResolveResult {
  checked: number;
  merged: number;
  queued: number;
  blocked: number;
  more: boolean;
  /** True when `tryLock` found another pass holding the merge lock, so nothing ran. */
  busy?: boolean;
}

/**
 * One bounded pass of the dedup job. Compares each unchecked live prospect
 * with its candidates, merges exact and high-score matches, and queues the
 * middle band for review. Running it again with nothing unchecked changes
 * nothing; the review queue has one row per pair.
 */
export async function resolveIdentities(
  db: Db,
  limit = 200,
  options: { tryLock?: boolean } = {},
): Promise<ResolveResult> {
  return retryableTransaction(db, async (tx) => {
    const result: ResolveResult = { checked: 0, merged: 0, queued: 0, blocked: 0, more: false };
    if (options.tryLock === true) {
      // The background job never waits: whoever holds the lock is already doing this work.
      const [row] = await tx.execute<{ ok: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${MERGE_LOCK}) AS ok`,
      );
      if (row?.ok !== true) return { ...result, busy: true };
    } else {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${MERGE_LOCK})`);
    }
    const pending = await tx
      .select({ id: prospects.id })
      .from(prospects)
      .where(
        and(
          isNull(prospects.dedupCheckedAt),
          isNull(prospects.mergedInto),
          isNull(prospects.erasedAt),
        ),
      )
      .orderBy(asc(prospects.createdAt), asc(prospects.id))
      .limit(limit + 1);
    result.more = pending.length > limit;
    for (const { id } of pending.slice(0, limit)) {
      let root = await resolveRoot(tx, id);
      if (root === undefined) continue;
      let profile = await profileOf(tx, root);
      for (const candidate of await candidateRoots(tx, root)) {
        const current = await resolveRoot(tx, candidate);
        if (current === undefined || current === root) continue;
        const other = await profileOf(tx, current);
        const decision = matchProfiles(profile, other);
        if (decision.decision === 'merge') {
          const survivor = await mergePair(tx, {
            aId: root,
            bId: current,
            rule: decision.rule,
            score: decision.score,
            actorUserId: null,
          });
          if (survivor === undefined) continue;
          result.merged += 1;
          root = survivor;
          profile = combineProfiles(profile, other);
        } else if (decision.decision === 'review') {
          await queueReview(tx, root, current, decision.score);
          result.queued += 1;
        } else if (decision.decision === 'blocked') {
          result.blocked += 1;
        }
      }
      await tx
        .update(prospects)
        .set({ dedupCheckedAt: sql`now()` })
        .where(and(eq(prospects.id, root), isNull(prospects.mergedInto)));
      result.checked += 1;
    }
    return result;
  });
}

/** Marks every live prospect unchecked, so the next pass compares everyone again. */
export async function markAllUnchecked(tx: Tx): Promise<void> {
  await tx
    .update(prospects)
    .set({ dedupCheckedAt: null })
    .where(and(isNull(prospects.mergedInto), isNull(prospects.erasedAt)));
}

/** Ops decides a queued pair: merge the two people, or keep them apart for good. */
export async function decideReview(
  db: Db,
  input: { pairId: string; decision: 'merge' | 'dismiss'; actorUserId: string },
): Promise<{ status: 'merged' | 'dismissed' | 'unchanged' }> {
  return retryableTransaction(db, async (tx) => {
    await lockExpertsForPersonalData(tx, [], [input.actorUserId]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MERGE_LOCK})`);
    const [pair] = await tx
      .select()
      .from(prospectReviewPairs)
      .where(eq(prospectReviewPairs.id, input.pairId))
      .for('update');
    if (pair === undefined || pair.status !== 'open') return { status: 'unchanged' as const };
    if (input.decision === 'dismiss') {
      await tx
        .update(prospectReviewPairs)
        .set({ status: 'dismissed', decidedAt: sql`now()`, decidedBy: input.actorUserId })
        .where(eq(prospectReviewPairs.id, pair.id));
      return { status: 'dismissed' as const };
    }
    const a = await resolveRoot(tx, pair.prospectA);
    const b = await resolveRoot(tx, pair.prospectB);
    if (a !== undefined && b !== undefined && a !== b) {
      const [left, right] = [await profileOf(tx, a), await profileOf(tx, b)];
      const decision = matchProfiles(left, right);
      if (decision.decision === 'blocked') return { status: 'unchanged' as const };
      await mergePair(tx, {
        aId: a,
        bId: b,
        rule: 'manual',
        score: pair.score,
        actorUserId: input.actorUserId,
      });
    }
    await tx
      .update(prospectReviewPairs)
      .set({ status: 'merged', decidedAt: sql`now()`, decidedBy: input.actorUserId })
      .where(and(eq(prospectReviewPairs.id, pair.id), eq(prospectReviewPairs.status, 'open')));
    return { status: 'merged' as const };
  });
}
