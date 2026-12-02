import {
  INTAKE_SOURCES,
  intakeRecords,
  prospects,
  type Db,
  type IntakeSource,
  type IntakeStatus,
} from '@aptura/db';
import { prospectDisplayId } from '@aptura/domain';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  cappedCount,
  clampLimit,
  keysetAfter,
  keysetKey,
  keysetOrder,
  toPage,
  type Keyset,
} from '../../../core/paging.js';
import type { Reason } from './candidate.js';
import { sourceRecordKey } from './envelope.js';
import { ADAPTERS } from './sources.js';
import { REPLAY_WINDOW_SECONDS } from './signature.js';

export interface SourceCounts {
  received: number;
  queued: number;
  accepted: number;
  quarantined: number;
  rejected: number;
  merged: number;
}

const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The Sources page header: each adapter, its rules, counts and last activity. */
export async function listIntakeSources(db: Db) {
  const rows = await db.execute<{
    source: IntakeSource;
    received: number;
    queued: number;
    accepted: number;
    quarantined: number;
    rejected: number;
    merged: number;
    last_received_at: string | null;
  }>(sql`
    SELECT r.source,
      count(*)::int AS received,
      count(*) FILTER (WHERE r.status = 'queued')::int AS queued,
      count(*) FILTER (WHERE r.status = 'imported')::int AS accepted,
      count(*) FILTER (WHERE r.status = 'quarantined')::int AS quarantined,
      count(*) FILTER (WHERE r.status = 'rejected')::int AS rejected,
      count(*) FILTER (WHERE r.status = 'imported' AND (
        p.merged_into IS NOT NULL
        OR EXISTS (SELECT 1 FROM ${prospects} other WHERE other.merged_into = p.id)
      ))::int AS merged,
      max(r.last_received_at) AS last_received_at
    FROM ${intakeRecords} r
    LEFT JOIN ${prospects} p ON p.id = r.prospect_id
    GROUP BY r.source`);
  const bySource = new Map(rows.map((row) => [row.source, row]));
  const now = Date.now();
  return INTAKE_SOURCES.map((source) => {
    const adapter = ADAPTERS[source];
    const row = bySource.get(source);
    const lastReceivedAt = row?.last_received_at ? new Date(row.last_received_at) : null;
    const counts: SourceCounts = {
      received: row?.received ?? 0,
      queued: row?.queued ?? 0,
      accepted: row?.accepted ?? 0,
      quarantined: row?.quarantined ?? 0,
      rejected: row?.rejected ?? 0,
      merged: row?.merged ?? 0,
    };
    const status =
      lastReceivedAt === null
        ? ('waiting' as const)
        : now - lastReceivedAt.getTime() > ACTIVE_WINDOW_MS
          ? ('idle' as const)
          : counts.quarantined > counts.accepted + counts.queued
            ? ('needs_attention' as const)
            : ('active' as const);
    return {
      source,
      label: adapter.label,
      description: adapter.description,
      version: adapter.version,
      format: adapter.format,
      unknownFields: adapter.unknownFields,
      defaultLawfulBasis: adapter.defaultLawfulBasis,
      rateLimit: adapter.rateLimit,
      replayWindowSeconds: REPLAY_WINDOW_SECONDS,
      samples: {
        valid: sampleText(adapter.samples.valid),
        invalid: sampleText(adapter.samples.invalid),
      },
      status,
      lastReceivedAt,
      counts,
    };
  });
}

function sampleText(sample: unknown): string {
  return typeof sample === 'string' ? sample : JSON.stringify(sample, null, 2);
}

/** Newest first, for both intake lists. */
const INTAKE_ORDER: Keyset = {
  sort: intakeRecords.lastReceivedAt,
  cast: 'timestamptz',
  id: intakeRecords.id,
  direction: 'desc',
};

/**
 * The quarantine, newest first. Ops sees the held payload so they can fix it;
 * nothing else in the system shows it, and erasure clears it.
 */
export async function listQuarantine(
  db: Db,
  input: { source?: IntakeSource | undefined; limit?: number; cursor?: string | undefined },
) {
  const limit = clampLimit(input.limit, 25);
  const matching = and(
    eq(intakeRecords.status, 'quarantined'),
    input.source === undefined ? undefined : eq(intakeRecords.source, input.source),
  );
  const rows = await db
    .select({
      pageKey: keysetKey(INTAKE_ORDER),
      id: intakeRecords.id,
      source: intakeRecords.source,
      reasons: intakeRecords.reasons,
      strippedFields: intakeRecords.strippedFields,
      heldPayload: intakeRecords.heldPayload,
      replayCount: intakeRecords.replayCount,
      receivedAt: intakeRecords.receivedAt,
      lastReceivedAt: intakeRecords.lastReceivedAt,
    })
    .from(intakeRecords)
    .where(and(matching, keysetAfter(INTAKE_ORDER, input.cursor)))
    .orderBy(...keysetOrder(INTAKE_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.id]);
  return {
    items: page.items.map(({ pageKey: _pageKey, ...row }) => ({
      ...row,
      reasons: row.reasons as Reason[],
      heldPayload: sampleText(row.heldPayload),
    })),
    nextCursor: page.nextCursor,
    total:
      input.cursor === undefined
        ? await cappedCount(
            db,
            db
              .select({ one: sql`1` })
              .from(intakeRecords)
              .where(matching),
          )
        : null,
  };
}

/** Recent records that got through, with the person they became. Metadata only. */
export async function listRecentIntake(
  db: Db,
  input: { source?: IntakeSource | undefined; limit?: number; cursor?: string | undefined } = {},
) {
  const limit = clampLimit(input.limit, 25);
  const matching = and(
    sql`${intakeRecords.status} <> 'quarantined'`,
    input.source === undefined ? undefined : eq(intakeRecords.source, input.source),
  );
  const rows = await db
    .select({
      pageKey: keysetKey(INTAKE_ORDER),
      id: intakeRecords.id,
      source: intakeRecords.source,
      status: intakeRecords.status,
      reasons: intakeRecords.reasons,
      provenance: intakeRecords.provenance,
      strippedFields: intakeRecords.strippedFields,
      prospectId: intakeRecords.prospectId,
      replayCount: intakeRecords.replayCount,
      lastReceivedAt: intakeRecords.lastReceivedAt,
      mergedInto: prospects.mergedInto,
      mergedIntoBy: sql<number>`(SELECT count(*)::int FROM ${prospects} other WHERE other.merged_into = ${prospects.id})`,
    })
    .from(intakeRecords)
    .leftJoin(prospects, eq(prospects.id, intakeRecords.prospectId))
    .where(and(matching, keysetAfter(INTAKE_ORDER, input.cursor)))
    .orderBy(...keysetOrder(INTAKE_ORDER))
    .limit(limit + 1);
  const page = toPage(rows, limit, (row) => [row.pageKey, row.id]);
  const total =
    input.cursor === undefined
      ? await cappedCount(
          db,
          db
            .select({ one: sql`1` })
            .from(intakeRecords)
            .where(matching),
        )
      : null;
  const items = page.items.map((row) => {
    const personId = row.mergedInto ?? row.prospectId;
    return {
      id: row.id,
      source: row.source,
      status: row.status,
      reasons: row.reasons as Reason[],
      fields: Object.keys(row.provenance as object).sort(),
      strippedFields: row.strippedFields,
      replayCount: row.replayCount,
      lastReceivedAt: row.lastReceivedAt,
      person: personId === null ? null : { id: personId, displayId: prospectDisplayId(personId) },
      merged: row.mergedInto !== null || row.mergedIntoBy > 0,
    };
  });
  return { items, nextCursor: page.nextCursor, total };
}

export type PartnerRecordStatus = IntakeStatus | 'unknown';

/**
 * What became of records a partner sent, by its own record IDs, for the
 * signed status route. Statuses and a merged flag only: no reasons beyond
 * codes, no prospect, no personal data.
 */
export async function partnerRecordStatus(
  db: Db,
  source: IntakeSource,
  sourceRecordIds: readonly string[],
) {
  const keys = new Map(sourceRecordIds.map((id) => [sourceRecordKey(id), id]));
  const rows =
    keys.size === 0
      ? []
      : await db
          .select({
            key: intakeRecords.sourceRecordKey,
            status: intakeRecords.status,
            reasons: intakeRecords.reasons,
            mergedInto: prospects.mergedInto,
            mergedIntoBy: sql<number>`(SELECT count(*)::int FROM ${prospects} other WHERE other.merged_into = ${prospects.id})`,
          })
          .from(intakeRecords)
          .leftJoin(prospects, eq(prospects.id, intakeRecords.prospectId))
          .where(
            and(
              eq(intakeRecords.source, source),
              inArray(intakeRecords.sourceRecordKey, [...keys.keys()]),
            ),
          );
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return [...keys].map(([key, sourceRecordId]) => {
    const row = byKey.get(key);
    return {
      sourceRecordId,
      status: (row?.status ?? 'unknown') as PartnerRecordStatus,
      reasons: (row?.reasons ?? []) as Reason[],
      merged:
        row !== undefined &&
        row.status === 'imported' &&
        (row.mergedInto !== null || row.mergedIntoBy > 0),
    };
  });
}
