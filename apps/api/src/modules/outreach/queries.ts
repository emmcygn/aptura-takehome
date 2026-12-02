import {
  outreachEnrollments,
  prospectMerges,
  prospectReviewPairs,
  prospects,
  prospectSourceRecords,
  prospectSources,
  type Db,
} from '@aptura/db';
import { prospectDisplayId } from '@aptura/domain';
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  cappedCount,
  clampLimit,
  containsPattern,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../core/paging.js';
import { clusterIds, clusterRecords, resolveRoot } from './identity.js';

/** Ops only. Every read here returns personal data about people who never signed up. */

const iso = (value: Date | null) => (value === null ? null : value.toISOString());

async function sourcesByRoot(db: Db, rootIds: readonly string[]) {
  if (rootIds.length === 0) return new Map<string, { kind: string; label: string }[]>();
  const rows = await db
    .selectDistinct({
      root: sql<string>`coalesce(${prospects.mergedInto}, ${prospects.id})`,
      kind: prospectSources.kind,
      label: prospectSources.label,
      sourceId: prospectSources.id,
    })
    .from(prospectSourceRecords)
    .innerJoin(prospects, eq(prospects.id, prospectSourceRecords.personId))
    .innerJoin(prospectSources, eq(prospectSources.id, prospectSourceRecords.sourceId))
    .where(or(inArray(prospects.id, [...rootIds]), inArray(prospects.mergedInto, [...rootIds])))
    .orderBy(asc(prospectSources.label));
  const byRoot = new Map<string, { kind: string; label: string }[]>();
  for (const row of rows) {
    const list = byRoot.get(row.root) ?? [];
    list.push({ kind: row.kind, label: row.label });
    byRoot.set(row.root, list);
  }
  return byRoot;
}

/** The people on this page who are in an open review pair. Reads only pairs touching them. */
async function openPairRoots(db: Db, rootIds: readonly string[]): Promise<Set<string>> {
  if (rootIds.length === 0) return new Set();
  const ids = sql.join(
    rootIds.map((rootId) => sql`${rootId}::uuid`),
    sql`, `,
  );
  const rows = await db.execute<{ a: string; b: string }>(sql`
    SELECT coalesce(pa.merged_into, pa.id) AS a, coalesce(pb.merged_into, pb.id) AS b
    FROM ${prospectReviewPairs} rp
    JOIN ${prospects} pa ON pa.id = rp.prospect_a
    JOIN ${prospects} pb ON pb.id = rp.prospect_b
    WHERE rp.status = 'open'
      AND (coalesce(pa.merged_into, pa.id) IN (${ids}) OR coalesce(pb.merged_into, pb.id) IN (${ids}))`);
  const roots = new Set<string>();
  for (const { a, b } of rows) {
    if (a === b) continue;
    roots.add(a);
    roots.add(b);
  }
  return roots;
}

/** Newest first. Backed by `prospects_live_first_seen_idx`. */
const PROSPECT_ORDER: Keyset = {
  sort: prospects.firstSeenAt,
  cast: 'timestamptz',
  id: prospects.id,
  direction: 'desc',
};

/**
 * Ops: one page of people (not merged-away IDs), newest first. The name search uses the
 * trigram index on `display_name`. The first page also carries the matching total and the
 * merged-ID count, both capped at `COUNT_CAP`.
 */
export async function listProspects(
  db: Db,
  input: {
    search?: string | undefined;
    status?: string | undefined;
    limit?: number;
    cursor?: string | undefined;
  },
) {
  const limit = clampLimit(input.limit);
  const search = input.search?.trim();
  const matching = and(
    isNull(prospects.mergedInto),
    search ? ilike(prospects.displayName, containsPattern(search)) : undefined,
    input.status ? eq(prospects.status, input.status as 'new') : undefined,
  );
  const rows = await db
    .select({
      id: prospects.id,
      displayName: prospects.displayName,
      primaryEmail: prospects.primaryEmail,
      headline: prospects.headline,
      status: prospects.status,
      firstSeenAt: prospects.firstSeenAt,
      expertUserId: prospects.expertUserId,
      erasedAt: prospects.erasedAt,
      pageKey: keysetKey(PROSPECT_ORDER),
      mergedCount: sql<number>`(SELECT count(*)::int FROM ${prospects} m WHERE m.merged_into = "prospects"."id")`,
    })
    .from(prospects)
    .where(and(matching, keysetAfter(PROSPECT_ORDER, input.cursor)))
    .orderBy(...keysetOrder(PROSPECT_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.id]);
  const ids = page.items.map(({ id }) => id);
  const sources = await sourcesByRoot(db, ids);
  const flagged = await openPairRoots(db, ids);
  const first = input.cursor === undefined;
  return {
    nextCursor: page.nextCursor,
    total: first
      ? await cappedCount(
          db,
          db
            .select({ one: sql`1` })
            .from(prospects)
            .where(matching),
        )
      : null,
    mergedIds: first
      ? await cappedCount(
          db,
          db
            .select({ one: sql`1` })
            .from(prospects)
            .where(isNotNull(prospects.mergedInto)),
        )
      : null,
    items: page.items.map((row) => {
      const chips = sources.get(row.id) ?? [];
      return {
        id: row.id,
        displayId: prospectDisplayId(row.id),
        name: row.displayName,
        email: row.primaryEmail,
        headline: row.headline,
        status: row.status,
        firstSeenAt: row.firstSeenAt.toISOString(),
        expertUserId: row.expertUserId,
        erased: row.erasedAt !== null,
        mergedCount: row.mergedCount,
        sources: dedupeSources(chips),
        possibleDuplicate: flagged.has(row.id),
      };
    }),
  };
}

function dedupeSources(chips: readonly { kind: string; label: string }[]) {
  const seen = new Map<string, { kind: string; label: string }>();
  for (const chip of chips) seen.set(`${chip.kind}:${chip.label}`, chip);
  return [...seen.values()];
}

export async function getProspect(db: Db, prospectId: string) {
  const rootId = await resolveRoot(db, prospectId);
  if (rootId === undefined) return null;
  const [root] = await db.select().from(prospects).where(eq(prospects.id, rootId));
  if (root === undefined) return null;
  const ids = await clusterIds(db, rootId);
  const records = await clusterRecords(db, rootId);
  const merges = await db
    .select()
    .from(prospectMerges)
    .where(or(inArray(prospectMerges.toId, ids), inArray(prospectMerges.fromId, ids)))
    .orderBy(asc(prospectMerges.at), asc(prospectMerges.id));
  const enrollments = await db
    .select()
    .from(outreachEnrollments)
    .where(inArray(outreachEnrollments.prospectId, ids))
    .orderBy(desc(outreachEnrollments.createdAt));
  const pairs = await db.execute<{
    id: string;
    score: string;
    other: string;
    other_name: string;
  }>(sql`
    SELECT rp.id, rp.score::text AS score, o.id AS other, o.display_name AS other_name
    FROM ${prospectReviewPairs} rp
    JOIN ${prospects} pa ON pa.id = rp.prospect_a
    JOIN ${prospects} pb ON pb.id = rp.prospect_b
    JOIN ${prospects} o ON o.id = CASE
      WHEN coalesce(pa.merged_into, pa.id) = ${rootId}::uuid THEN coalesce(pb.merged_into, pb.id)
      ELSE coalesce(pa.merged_into, pa.id) END
    WHERE rp.status = 'open'
      AND (coalesce(pa.merged_into, pa.id) = ${rootId}::uuid OR coalesce(pb.merged_into, pb.id) = ${rootId}::uuid)
      AND coalesce(pa.merged_into, pa.id) <> coalesce(pb.merged_into, pb.id)
    ORDER BY rp.score DESC`);
  return {
    requestedId: prospectId,
    redirected: rootId !== prospectId,
    id: root.id,
    displayId: prospectDisplayId(root.id),
    name: root.displayName,
    email: root.primaryEmail,
    headline: root.headline,
    domains: root.domains,
    status: root.status,
    firstSeenAt: root.firstSeenAt.toISOString(),
    convertedAt: iso(root.convertedAt),
    expertUserId: root.expertUserId,
    erased: root.erasedAt !== null,
    ids: ids.map((id) => ({ id, displayId: prospectDisplayId(id), survivor: id === rootId })),
    records: records.map(({ record, sourceKind, sourceLabel }) => {
      const raw = record.raw as Record<string, unknown>;
      const text = (key: string) => (typeof raw[key] === 'string' ? (raw[key] as string) : null);
      return {
        id: record.id,
        originalDisplayId: prospectDisplayId(record.personId),
        sourceKind,
        sourceLabel,
        sourceKey: record.sourceKey,
        fullName: text('fullName'),
        email: text('email'),
        linkedin: record.linkedinSlug,
        npi: record.npi,
        orcid: record.orcid,
        phone: record.phoneE164,
        employer: text('employer'),
        title: text('title'),
        domains: record.domains,
        createdAt: record.createdAt.toISOString(),
      };
    }),
    merges: merges.map((merge) => ({
      id: merge.id,
      fromDisplayId: prospectDisplayId(merge.fromId),
      toDisplayId: prospectDisplayId(merge.toId),
      rule: merge.rule,
      score: merge.score,
      by: merge.actorUserId === null ? 'dedup job' : 'ops',
      at: merge.at.toISOString(),
    })),
    reviewPairs: pairs.map((pair) => ({
      id: pair.id,
      score: Number(pair.score),
      otherId: pair.other,
      otherDisplayId: prospectDisplayId(pair.other),
      otherName: pair.other_name,
    })),
    enrollments: enrollments.map((enrollment) => ({
      id: enrollment.id,
      campaign: enrollment.campaign,
      template: `${enrollment.templateKey} v${enrollment.templateVersion}`,
      state: enrollment.state,
      sendOutcome: enrollment.sendOutcome,
      stopReason: enrollment.stopReason,
      sentAt: iso(enrollment.sentAt),
      convertedAt: iso(enrollment.convertedAt),
    })),
  };
}

export async function listSources(db: Db) {
  const rows = await db
    .select({
      id: prospectSources.id,
      kind: prospectSources.kind,
      label: prospectSources.label,
      createdAt: prospectSources.createdAt,
      records: sql<number>`count(${prospectSourceRecords.id})::int`,
    })
    .from(prospectSources)
    .leftJoin(prospectSourceRecords, eq(prospectSourceRecords.sourceId, prospectSources.id))
    .groupBy(prospectSources.id)
    .orderBy(desc(prospectSources.createdAt), desc(prospectSources.id))
    .limit(100);
  const [pending] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(prospects)
    .where(
      and(
        isNull(prospects.dedupCheckedAt),
        isNull(prospects.mergedInto),
        isNull(prospects.erasedAt),
      ),
    );
  const [merges] = await db
    .select({
      automatic: sql<number>`count(*) FILTER (WHERE actor_user_id IS NULL)::int`,
      manual: sql<number>`count(*) FILTER (WHERE actor_user_id IS NOT NULL)::int`,
    })
    .from(prospectMerges);
  const [review] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(prospectReviewPairs)
    .where(eq(prospectReviewPairs.status, 'open'));
  return {
    sources: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    dedup: {
      unchecked: pending?.count ?? 0,
      autoMerges: merges?.automatic ?? 0,
      manualMerges: merges?.manual ?? 0,
      openReview: review?.count ?? 0,
    },
  };
}

export async function listReviewPairs(db: Db) {
  const rows = await db.execute<{
    id: string;
    score: string;
    a: string;
    b: string;
    a_name: string;
    b_name: string;
    a_headline: string | null;
    b_headline: string | null;
  }>(sql`
    SELECT rp.id, rp.score::text AS score, ra.id AS a, rb.id AS b,
      ra.display_name AS a_name, rb.display_name AS b_name,
      ra.headline AS a_headline, rb.headline AS b_headline
    FROM ${prospectReviewPairs} rp
    JOIN ${prospects} pa ON pa.id = rp.prospect_a
    JOIN ${prospects} pb ON pb.id = rp.prospect_b
    JOIN ${prospects} ra ON ra.id = coalesce(pa.merged_into, pa.id)
    JOIN ${prospects} rb ON rb.id = coalesce(pb.merged_into, pb.id)
    WHERE rp.status = 'open' AND ra.id <> rb.id
    ORDER BY rp.score DESC, rp.id
    LIMIT 100`);
  return rows.map((row) => ({
    id: row.id,
    score: Number(row.score),
    a: {
      id: row.a,
      displayId: prospectDisplayId(row.a),
      name: row.a_name,
      headline: row.a_headline,
    },
    b: {
      id: row.b,
      displayId: prospectDisplayId(row.b),
      name: row.b_name,
      headline: row.b_headline,
    },
  }));
}

const ENROLLMENT_ORDER: Keyset = {
  sort: outreachEnrollments.createdAt,
  cast: 'timestamptz',
  id: outreachEnrollments.id,
  direction: 'desc',
};

/** Ops: invites sent, newest first, 50 at a time. Search matches the person's name. */
export async function listEnrollments(
  db: Db,
  input: {
    cursor?: string | undefined;
    limit?: number;
    search?: string | undefined;
    state?: string | undefined;
  } = {},
) {
  const limit = clampLimit(input.limit);
  const search = input.search?.trim();
  const matching = and(
    search ? ilike(prospects.displayName, containsPattern(search)) : undefined,
    input.state ? eq(outreachEnrollments.state, input.state as 'queued') : undefined,
  );
  const rows = await db
    .select({
      pageKey: keysetKey(ENROLLMENT_ORDER),
      id: outreachEnrollments.id,
      prospectId: outreachEnrollments.prospectId,
      name: prospects.displayName,
      campaign: outreachEnrollments.campaign,
      state: outreachEnrollments.state,
      sendOutcome: outreachEnrollments.sendOutcome,
      stopReason: outreachEnrollments.stopReason,
      sentAt: outreachEnrollments.sentAt,
      createdAt: outreachEnrollments.createdAt,
    })
    .from(outreachEnrollments)
    .innerJoin(prospects, eq(prospects.id, outreachEnrollments.prospectId))
    .where(and(matching, keysetAfter(ENROLLMENT_ORDER, input.cursor)))
    .orderBy(...keysetOrder(ENROLLMENT_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.id]);
  return {
    items: page.items.map(({ pageKey: _pageKey, ...row }) => ({
      ...row,
      displayId: prospectDisplayId(row.prospectId),
      sentAt: iso(row.sentAt),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor: page.nextCursor,
    total:
      input.cursor === undefined
        ? await cappedCount(
            db,
            db
              .select({ one: sql`1` })
              .from(outreachEnrollments)
              .innerJoin(prospects, eq(prospects.id, outreachEnrollments.prospectId))
              .where(matching),
          )
        : null,
  };
}

/** For the ops expert record: where this expert came from. */
export async function expertSourcing(db: Db, expertId: string) {
  const [root] = await db.select().from(prospects).where(eq(prospects.expertUserId, expertId));
  if (root === undefined) return null;
  const records = await clusterRecords(db, root.id);
  const ids = await clusterIds(db, root.id);
  const [converting] = await db
    .select({
      campaign: outreachEnrollments.campaign,
      convertedAt: outreachEnrollments.convertedAt,
    })
    .from(outreachEnrollments)
    .where(
      and(inArray(outreachEnrollments.prospectId, ids), eq(outreachEnrollments.state, 'converted')),
    )
    .limit(1);
  return {
    prospectId: root.id,
    displayId: prospectDisplayId(root.id),
    firstSeenAt: root.firstSeenAt.toISOString(),
    convertedAt: iso(root.convertedAt),
    sources: [...new Set(records.map(({ sourceLabel }) => sourceLabel))],
    mergedIds: ids.length - 1,
    convertedVia: converting?.campaign ?? null,
  };
}
