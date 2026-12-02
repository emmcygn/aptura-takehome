import {
  intakeRecords,
  intakeSourceLinks,
  prospectSourceRecords,
  type Db,
  type IntakeSource,
  type Tx,
} from '@aptura/db';
import { and, eq, sql } from 'drizzle-orm';
import { recordModuleEvent } from '../../../core/events/record-event.js';
import { retryableTransaction } from '../../../core/transaction.js';
import { enqueueDedup } from '../demo.js';
import { events } from '../events.js';
import { createSource, importRecords, type ImportRow } from '../identity.js';
import { prospectCandidateSchema, type ProspectCandidate } from './candidate.js';
import { isSuppressedHash } from './gate.js';
import { adapterFor } from './sources.js';

async function linkedSource(tx: Tx, source: IntakeSource): Promise<string | undefined> {
  const [link] = await tx
    .select({ id: intakeSourceLinks.prospectSourceId })
    .from(intakeSourceLinks)
    .where(eq(intakeSourceLinks.source, source));
  return link?.id;
}

/**
 * The W1 source an intake source feeds, made once. Two first imports can race
 * here: the loser's link insert does nothing (ON CONFLICT DO NOTHING) and it
 * re-reads the winner's link. Its own prospect source row goes too: it was made
 * in a savepoint that is rolled back, so no orphan source is left.
 */
async function prospectSourceFor(tx: Tx, source: IntakeSource): Promise<string> {
  const existing = await linkedSource(tx, source);
  if (existing !== undefined) return existing;
  const adapter = adapterFor(source);
  const won = await tx
    .transaction(async (sp) => {
      const id = await createSource(sp, {
        kind: adapter.prospectSourceKind,
        label: `Intake gateway: ${adapter.label}`,
        createdBy: null,
      });
      const [inserted] = await sp
        .insert(intakeSourceLinks)
        .values({ source, prospectSourceId: id })
        .onConflictDoNothing({ target: intakeSourceLinks.source })
        .returning({ id: intakeSourceLinks.prospectSourceId });
      // Lost the race: roll back the savepoint so the unused source goes too.
      if (inserted === undefined) throw new LostLinkRace();
      return inserted.id;
    })
    .catch((error: unknown) => {
      if (error instanceof LostLinkRace) return undefined;
      throw error;
    });
  if (won !== undefined) return won;
  const winner = await linkedSource(tx, source);
  if (winner === undefined) throw new Error(`intake source link for ${source} vanished`);
  return winner;
}

class LostLinkRace extends Error {}

/** The job the person holds now: current first, then the latest start. */
function currentJob(candidate: ProspectCandidate) {
  return [...candidate.jobs].sort(
    (a, b) => Number(b.current) - Number(a.current) || (b.start ?? '').localeCompare(a.start ?? ''),
  )[0];
}

/**
 * The canonical candidate as a W1 import row. The match keys W1 uses go in
 * its columns; the rest (other addresses, job history, credentials, location,
 * consent, provenance) goes in the record's raw JSON, which W1's erasure
 * clears with the rest of the record.
 */
export function toImportRow(candidate: ProspectCandidate, sourceKey: string): ImportRow {
  const job = currentJob(candidate);
  const extra = {
    schemaVersion: candidate.schemaVersion,
    name: candidate.name,
    emails: candidate.emails,
    phones: candidate.phones,
    jobs: candidate.jobs,
    credentials: candidate.credentials,
    location: candidate.location,
    headline: candidate.headline,
    notes: candidate.notes,
    consent: candidate.consent,
    provenance: candidate.provenance,
  };
  // Fits `prospect_source_records_raw_size_check` (20 kB) with room for W1's own fields.
  if (Buffer.byteLength(JSON.stringify(extra)) > 14_000) {
    extra.notes = null;
    extra.jobs = extra.jobs.slice(0, 5);
    extra.credentials = extra.credentials.slice(0, 5);
  }
  return {
    sourceKey,
    fullName: candidate.name.full,
    email: candidate.emails[0] ?? null,
    linkedin: candidate.linkedinSlug,
    npi: candidate.npi,
    orcid: candidate.orcid,
    phone: candidate.phones[0]?.e164 ?? null,
    employer: job?.organization ?? null,
    title: job?.title ?? null,
    domains: candidate.specialties,
    extra,
  };
}

export type ImportOutcome = 'imported' | 'skipped' | 'rejected';

/**
 * The worker's half: one queued record into `prospect_source_records`, which
 * gives it W1's stable prospect ID at once, then the dedup job. Repeat-safe:
 * a record that is no longer queued is skipped, and the row lock makes two
 * deliveries take turns.
 */
export async function importIntakeRecord(db: Db, intakeRecordId: string): Promise<ImportOutcome> {
  return retryableTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(intakeRecords)
      .where(eq(intakeRecords.id, intakeRecordId))
      .for('update');
    if (row === undefined || row.status !== 'queued') return 'skipped' as const;
    const parsed = prospectCandidateSchema.safeParse(row.candidate);
    // Erased between the gate and now, or a candidate this version cannot read.
    if ((await isSuppressedHash(tx, row.emailHashes)) || !parsed.success) {
      await tx
        .update(intakeRecords)
        .set({
          status: 'rejected',
          candidate: null,
          provenance: {},
          reasons: [{ code: parsed.success ? 'suppressed' : 'invalid_type', path: '(root)' }],
        })
        .where(eq(intakeRecords.id, row.id));
      return 'rejected' as const;
    }
    const sourceId = await prospectSourceFor(tx, row.source);
    const sourceKey = `intake:${row.sourceRecordKey}`;
    await importRecords(tx, {
      sourceId,
      rows: [toImportRow(parsed.data, sourceKey)],
      actor: null,
    });
    const [record] = await tx
      .select({ personId: prospectSourceRecords.personId })
      .from(prospectSourceRecords)
      .where(
        and(
          eq(prospectSourceRecords.sourceId, sourceId),
          eq(prospectSourceRecords.sourceKey, sourceKey),
        ),
      );
    if (record === undefined) throw new Error('intake import saved no source record');
    await tx
      .update(intakeRecords)
      .set({
        status: 'imported',
        candidate: null,
        prospectId: record.personId,
        importedAt: sql`now()`,
      })
      .where(eq(intakeRecords.id, row.id));
    await recordModuleEvent(tx, events, {
      actor: null,
      type: 'intake_record.imported',
      subjectType: 'intake_record',
      subjectId: row.id,
      payload: { prospectId: record.personId },
    });
    // At most one dedup job a minute, however many records arrive.
    await enqueueDedup(tx);
    return 'imported' as const;
  });
}
