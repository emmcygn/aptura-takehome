import { createHash } from 'node:crypto';
import {
  contactSuppressions,
  intakeRecords,
  type Db,
  type IntakeSource,
  type IntakeStatus,
  type Tx,
} from '@aptura/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { recordModuleEvent } from '../../../core/events/record-event.js';
import { enqueueInTx } from '../../../core/jobs/outbox.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { events } from '../events.js';
import { canonicalize, type ProspectCandidate, type Reason } from './candidate.js';
import {
  MAX_RECORD_BYTES,
  SUPPORTED_SCHEMA_VERSIONS,
  sourceRecordKey,
  type IntakeEnvelope,
} from './envelope.js';
import { normalizeEmailStrict } from './normalize.js';
import { adapterFor } from './sources.js';

/*
 * The gate. Every transport (signed HTTP, ops sends, replays) ends here with
 * envelopes. It runs the source's adapter, normalises and checks the result,
 * and in one transaction per request saves each record once per
 * `(source, sourceRecordId)` and queues the valid ones for the worker.
 *
 * Nothing here logs or returns a payload value. Reasons are fixed codes plus
 * field paths.
 */

export type GateStatus = IntakeStatus | 'duplicate';

export interface GateOutcome {
  sourceRecordId: string;
  status: GateStatus;
  intakeRecordId: string | null;
  reasons: Reason[];
}

/** The same hash as `contact_suppressions.email_hash` (outreach.ts `hashEmail`). */
export const hashEmail = (email: string) =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

type Evaluation =
  | { status: 'queued'; candidate: ProspectCandidate; stripped: string[]; emailHashes: string[] }
  | {
      status: 'quarantined';
      reasons: Reason[];
      held: unknown;
      stripped: string[];
      emailHashes: string[];
    }
  | { status: 'rejected'; reasons: Reason[]; emailHashes: string[] };

const EMAIL_LIKE = /[^\s"'<>(),;:]+@[^\s"'<>(),;:]+\.[a-z]{2,}/gi;

/** Hashes of every email-looking string anywhere in a payload, so erasure finds held rows. */
export function emailHashesIn(payload: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 6) return;
    if (typeof value === 'string') {
      for (const match of value.matchAll(EMAIL_LIKE)) {
        const email = normalizeEmailStrict(match[0]);
        if (email.ok) found.add(hashEmail(email.value));
      }
    } else if (Array.isArray(value)) value.slice(0, 200).forEach((item) => visit(item, depth + 1));
    else if (typeof value === 'object' && value !== null) {
      Object.values(value)
        .slice(0, 200)
        .forEach((item) => visit(item, depth + 1));
    }
  };
  visit(payload, 0);
  return [...found].sort();
}

function byteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** The pure part of the gate: adapter, normalisers and checks. No database. */
export function evaluate(envelope: IntakeEnvelope, today = new Date()): Evaluation {
  if (byteLength(envelope.payload) > MAX_RECORD_BYTES) {
    // Too large to hold for a fix: refused, and nothing is kept.
    return {
      status: 'rejected',
      reasons: [{ code: 'record_too_large', path: '(root)' }],
      emailHashes: [],
    };
  }
  const emailHashes = emailHashesIn(envelope.payload);
  if (!(SUPPORTED_SCHEMA_VERSIONS as readonly number[]).includes(envelope.schemaVersion)) {
    return {
      status: 'quarantined',
      reasons: [{ code: 'schema_version_unsupported', path: 'schemaVersion' }],
      held: envelope.payload,
      stripped: [],
      emailHashes,
    };
  }
  const adapter = adapterFor(envelope.source);
  let mapped;
  try {
    mapped = adapter.map(envelope.payload);
  } catch {
    mapped = {
      ok: false as const,
      reasons: [{ code: 'payload_invalid' as const, path: '(root)' }],
    };
  }
  if (!mapped.ok) {
    return {
      status: 'quarantined',
      reasons: mapped.reasons,
      held: envelope.payload,
      stripped: [],
      emailHashes,
    };
  }
  const result = canonicalize(mapped.draft, {
    adapter: adapter.version,
    origins: mapped.origins,
    defaultLawfulBasis: adapter.defaultLawfulBasis,
    today,
  });
  const refused = mapped.refused ?? [];
  if (!result.ok || refused.length > 0) {
    return {
      status: 'quarantined',
      reasons: [...refused, ...(result.ok ? [] : result.reasons)],
      held: envelope.payload,
      stripped: mapped.stripped,
      emailHashes,
    };
  }
  const hashes = new Set([...emailHashes, ...result.candidate.emails.map(hashEmail)]);
  return {
    status: 'queued',
    candidate: result.candidate,
    stripped: mapped.stripped,
    emailHashes: [...hashes].sort(),
  };
}

/** An erased or unsubscribed person is never taken in again, from any source. */
export async function isSuppressedHash(tx: Tx | Db, hashes: readonly string[]): Promise<boolean> {
  if (hashes.length === 0) return false;
  const [row] = await tx
    .select({ id: contactSuppressions.id })
    .from(contactSuppressions)
    .where(inArray(contactSuppressions.emailHash, [...hashes]))
    .limit(1);
  return row !== undefined;
}

/** The columns an evaluation writes. Only metadata survives past `queued`/`quarantined`. */
function columnsFor(evaluation: Evaluation, suppressed: boolean) {
  if (suppressed) {
    return {
      status: 'rejected' as const,
      reasons: [{ code: 'suppressed', path: '(root)' }],
      provenance: {},
      strippedFields: [],
      candidate: null,
      heldPayload: null,
      emailHashes: evaluation.emailHashes,
    };
  }
  switch (evaluation.status) {
    case 'queued':
      return {
        status: 'queued' as const,
        reasons: [],
        provenance: evaluation.candidate.provenance,
        strippedFields: evaluation.stripped,
        candidate: evaluation.candidate,
        heldPayload: null,
        emailHashes: evaluation.emailHashes,
      };
    case 'quarantined':
      return {
        status: 'quarantined' as const,
        reasons: evaluation.reasons.slice(0, 100),
        provenance: {},
        strippedFields: evaluation.stripped,
        candidate: null,
        heldPayload: evaluation.held as object,
        emailHashes: evaluation.emailHashes,
      };
    case 'rejected':
      return {
        status: 'rejected' as const,
        reasons: evaluation.reasons,
        provenance: {},
        strippedFields: [],
        candidate: null,
        heldPayload: null,
        emailHashes: evaluation.emailHashes,
      };
  }
}

/**
 * Takes a batch of envelopes from one source. Idempotent on
 * `(source, sourceRecordId)`: a record already queued, imported or rejected
 * is a `duplicate` and changes nothing. A quarantined one is checked again
 * with what was sent, so fixing it at the source and resending works.
 */
export async function receive(
  db: Db,
  envelopes: readonly IntakeEnvelope[],
  actor: { id: string } | null,
): Promise<GateOutcome[]> {
  const today = new Date();
  const evaluated = envelopes.map((envelope) => ({
    envelope,
    evaluation: evaluate(envelope, today),
  }));
  return retryableTransaction(db, async (tx) => {
    const outcomes: GateOutcome[] = [];
    for (const { envelope, evaluation } of evaluated) {
      outcomes.push(await save(tx, envelope, evaluation, actor));
    }
    return outcomes;
  });
}

async function save(
  tx: Tx,
  envelope: IntakeEnvelope,
  evaluation: Evaluation,
  actor: { id: string } | null,
): Promise<GateOutcome> {
  const key = sourceRecordKey(envelope.sourceRecordId);
  const suppressed = await isSuppressedHash(tx, evaluation.emailHashes);
  const columns = columnsFor(evaluation, suppressed);
  const [existing] = await tx
    .select({ id: intakeRecords.id, status: intakeRecords.status })
    .from(intakeRecords)
    .where(and(eq(intakeRecords.source, envelope.source), eq(intakeRecords.sourceRecordKey, key)))
    .for('update');
  let id: string;
  if (existing !== undefined && existing.status !== 'quarantined') {
    return {
      sourceRecordId: envelope.sourceRecordId,
      status: 'duplicate',
      intakeRecordId: existing.id,
      reasons: [],
    };
  }
  if (existing !== undefined) {
    await tx
      .update(intakeRecords)
      .set({ ...columns, schemaVersion: envelope.schemaVersion, lastReceivedAt: sql`now()` })
      .where(eq(intakeRecords.id, existing.id));
    id = existing.id;
  } else {
    const [inserted] = await tx
      .insert(intakeRecords)
      .values({
        ...columns,
        source: envelope.source,
        sourceRecordKey: key,
        schemaVersion: envelope.schemaVersion,
        receivedAt: new Date(envelope.receivedAt),
      })
      .onConflictDoNothing()
      .returning({ id: intakeRecords.id });
    if (inserted === undefined) {
      // Another request saved it first.
      return {
        sourceRecordId: envelope.sourceRecordId,
        status: 'duplicate',
        intakeRecordId: null,
        reasons: [],
      };
    }
    id = inserted.id;
  }
  await afterSave(tx, id, envelope.source, columns.status, actor);
  return {
    sourceRecordId: envelope.sourceRecordId,
    status: columns.status,
    intakeRecordId: id,
    reasons: columns.reasons as Reason[],
  };
}

async function afterSave(
  tx: Tx,
  id: string,
  source: IntakeSource,
  status: IntakeStatus,
  actor: { id: string } | null,
) {
  await recordModuleEvent(tx, events, {
    actor: actor === null ? null : { id: actor.id, role: 'ops' },
    type: 'intake_record.received',
    subjectType: 'intake_record',
    subjectId: id,
    payload: { source, status },
  });
  if (status === 'queued')
    await enqueueInTx(tx, 'outreach.import_intake_record', { intakeRecordId: id });
}

/**
 * Ops replays a quarantined record, with a fixed payload or as it was (after an
 * adapter fix). It goes through the same adapter and checks as a new record.
 */
export async function replay(
  db: Db,
  input: { intakeRecordId: string; payload?: unknown; actorUserId: string },
): Promise<{ status: IntakeStatus | 'not_quarantined'; reasons: Reason[] }> {
  return retryableTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(intakeRecords)
      .where(eq(intakeRecords.id, input.intakeRecordId))
      .for('update');
    if (row === undefined || row.status !== 'quarantined') {
      return { status: 'not_quarantined' as const, reasons: [] };
    }
    const fixed = input.payload !== undefined;
    const evaluation = evaluate({
      source: row.source,
      sourceRecordId: 'replay',
      receivedAt: row.receivedAt.toISOString(),
      // A payload ops fixed by hand is in today's format.
      schemaVersion: fixed ? 1 : row.schemaVersion,
      payload: fixed ? input.payload : row.heldPayload,
    });
    const suppressed = await isSuppressedHash(tx, evaluation.emailHashes);
    const columns = columnsFor(evaluation, suppressed);
    await tx
      .update(intakeRecords)
      .set({
        ...columns,
        schemaVersion: fixed ? 1 : row.schemaVersion,
        replayCount: sql`${intakeRecords.replayCount} + 1`,
        lastReceivedAt: sql`now()`,
      })
      .where(eq(intakeRecords.id, row.id));
    await recordModuleEvent(tx, events, {
      actor: { id: input.actorUserId, role: 'ops' },
      type: 'intake_record.replayed',
      subjectType: 'intake_record',
      subjectId: row.id,
      payload: { status: columns.status },
    });
    if (columns.status === 'queued') {
      await enqueueInTx(tx, 'outreach.import_intake_record', { intakeRecordId: row.id });
    }
    return { status: columns.status, reasons: columns.reasons as Reason[] };
  });
}

/**
 * Erasure and suppression: drops anything still held about these addresses
 * and marks the rows rejected. Imported rows hold no personal data already.
 */
export async function purgeHeldIntake(tx: Tx, emailHashes: readonly string[]): Promise<number> {
  if (emailHashes.length === 0) return 0;
  const rows = await tx
    .update(intakeRecords)
    .set({
      status: 'rejected',
      reasons: [{ code: 'suppressed', path: '(root)' }],
      candidate: null,
      heldPayload: null,
      provenance: {},
    })
    .where(
      and(
        inArray(intakeRecords.status, ['queued', 'quarantined']),
        sql`${intakeRecords.emailHashes} && ${sql.param([...emailHashes])}::text[]`,
      ),
    )
    .returning({ id: intakeRecords.id });
  return rows.length;
}
