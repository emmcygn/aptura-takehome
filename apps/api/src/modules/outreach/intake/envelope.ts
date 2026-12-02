import { createHash } from 'node:crypto';
import { INTAKE_SOURCES } from '@aptura/db';
import { z } from 'zod';
import { parseCsvLines } from '../csv.js';
import { safeKey, type Reason } from './candidate.js';

/** The envelope versions the gate understands. */
export const SUPPORTED_SCHEMA_VERSIONS = [1] as const;

/** Printable ASCII, no spaces: an ID, not a sentence. */
export const sourceRecordId = z.string().regex(/^[\x21-\x7e]{1,200}$/);

/** One record from one source. Every transport builds these; the gate takes nothing else. */
export const envelopeSchema = z.strictObject({
  source: z.enum(INTAKE_SOURCES),
  sourceRecordId,
  receivedAt: z.iso.datetime({ offset: true }),
  schemaVersion: z.int().min(1).max(1000),
  payload: z.unknown(),
});
export type IntakeEnvelope = z.infer<typeof envelopeSchema>;

/** Largest JSON payload for one record, in bytes. */
export const MAX_RECORD_BYTES = 16_000;
/** Most records in one request. */
export const MAX_BATCH_RECORDS = 100;
/** Largest request body for the signed HTTP route and ops sends. */
export const MAX_BODY_BYTES = 256 * 1024;

/** The body a server posts to `/api/intake/v1/<source>`. */
export const httpBatchSchema = z.strictObject({
  schemaVersion: z.int().min(1).max(1000),
  records: z
    .array(z.strictObject({ sourceRecordId, payload: z.unknown() }))
    .min(1)
    .max(MAX_BATCH_RECORDS),
});

/** The idempotency key: a hash, because a sender's record ID may be an email address. */
export function sourceRecordKey(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

export type CsvRows =
  | { ok: true; rows: { sourceRecordId: string; payload: Record<string, string> }[] }
  | { ok: false; reasons: Reason[] };

/**
 * Splits CSV text into one payload per row. With `refuse`, a column the
 * adapter does not know rejects the whole file. A row's ID is its `idColumn`
 * cell, or else a hash of the row, so sending the same file twice is a no-op.
 */
export function csvToRecords(
  text: string,
  input: {
    columns: readonly string[] | null;
    idColumn: string | ((row: Record<string, string>) => string | null) | null;
    /** Most rows in one go: one request's worth unless the caller chunks (the CLI). */
    maxRows?: number;
  },
): CsvRows {
  const lines = parseCsvLines(text);
  const [header, ...body] = lines;
  if (header === undefined || body.length === 0) {
    return { ok: false, reasons: [{ code: 'missing_field', path: 'csv.rows' }] };
  }
  const columns = header.map((cell) => cell.trim());
  const reasons: Reason[] = [];
  if (new Set(columns).size !== columns.length)
    reasons.push({ code: 'payload_invalid', path: 'csv.header' });
  if (input.columns !== null) {
    for (const column of columns) {
      if (!input.columns.includes(column))
        reasons.push({ code: 'unknown_field', path: `csv.header.${safeKey(column)}` });
    }
  }
  if (body.length > (input.maxRows ?? MAX_BATCH_RECORDS))
    reasons.push({ code: 'too_many', path: 'csv.rows' });
  if (reasons.length > 0) return { ok: false, reasons };
  const rows: { sourceRecordId: string; payload: Record<string, string> }[] = [];
  body.forEach((cells, index) => {
    if (cells.length !== columns.length) {
      reasons.push({ code: 'payload_invalid', path: `csv.line.${index + 2}` });
      return;
    }
    const payload: Record<string, string> = {};
    columns.forEach((column, at) => {
      const value = cells[at] ?? '';
      if (value.trim().length > 0) payload[column] = value;
    });
    const explicit =
      typeof input.idColumn === 'function'
        ? input.idColumn(payload)
        : input.idColumn !== null
          ? (payload[input.idColumn]?.trim() ?? null)
          : null;
    const id =
      explicit && /^[\x21-\x7e]{1,200}$/.test(explicit)
        ? explicit
        : `row:${sourceRecordKey(JSON.stringify(cells.map((cell) => cell.trim()))).slice(0, 32)}`;
    rows.push({ sourceRecordId: id, payload });
  });
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, rows };
}
