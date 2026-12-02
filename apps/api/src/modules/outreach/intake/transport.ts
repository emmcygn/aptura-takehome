import type { Env } from '@aptura/config';
import type { Db, IntakeSource } from '@aptura/db';
import { AppError } from '../../../core/errors/app-error.js';
import { consumeRateLimit } from '../../../core/rate-limit.js';
import type { Reason } from './candidate.js';
import {
  csvToRecords,
  httpBatchSchema,
  MAX_BATCH_RECORDS,
  MAX_BODY_BYTES,
  type IntakeEnvelope,
} from './envelope.js';
import { receive, type GateOutcome } from './gate.js';
import { CSV_INTAKE_COLUMNS } from './adapters/csv.js';
import { reasonsFromIssues } from './candidate.js';
import { normalizeLinkedinStrict } from './normalize.js';
import { adapterFor, isIntakeSource } from './sources.js';
import { signingKey, verifySignature } from './signature.js';

/*
 * Transports turn what arrives (a signed HTTP body, CSV text, a form) into
 * envelopes for the gate. They own the request-level rules: payload size,
 * batch size, the per-source rate limit and, for HTTP, the signature.
 */

export type BatchResult =
  | { ok: true; results: GateOutcome[]; summary: Record<string, number> }
  | { ok: false; reasons: Reason[] };

type Deps = { db: Db; env: Pick<Env, 'SESSION_SECRET'> };

export async function consumeSourceLimit(deps: Deps, source: IntakeSource) {
  const { limit, windowSeconds } = adapterFor(source).rateLimit;
  await consumeRateLimit(deps, { name: `intake.${source}`, limit, windowSeconds }, [source]);
}

function summarize(results: readonly GateOutcome[]) {
  const summary: Record<string, number> = {};
  for (const { status } of results) summary[status] = (summary[status] ?? 0) + 1;
  return summary;
}

const envelope = (
  source: IntakeSource,
  receivedAt: Date,
  schemaVersion: number,
  record: { sourceRecordId: string; payload: unknown },
): IntakeEnvelope => ({
  source,
  sourceRecordId: record.sourceRecordId,
  receivedAt: receivedAt.toISOString(),
  schemaVersion,
  payload: record.payload,
});

/** CSV text from ops, for the CSV and LinkedIn export sources. */
export function csvRecords(source: IntakeSource, text: string) {
  if (source === 'linkedin_export') {
    return csvToRecords(text, {
      columns: null,
      idColumn: (row) => {
        const slug = row.URL ? normalizeLinkedinStrict(row.URL) : null;
        return slug?.ok ? `linkedin:${slug.value}` : null;
      },
    });
  }
  return csvToRecords(text, { columns: CSV_INTAKE_COLUMNS, idColumn: 'id' });
}

/**
 * One batch for one source, from an already authenticated caller: ops, or a
 * signed HTTP request. `records` are `{sourceRecordId, payload}`.
 */
export async function submitBatch(
  deps: Deps,
  input: {
    source: IntakeSource;
    schemaVersion: number;
    records: readonly { sourceRecordId: string; payload: unknown }[];
    actor: { id: string } | null;
  },
): Promise<BatchResult> {
  if (input.records.length === 0)
    return { ok: false, reasons: [{ code: 'missing_field', path: 'records' }] };
  if (input.records.length > MAX_BATCH_RECORDS)
    return { ok: false, reasons: [{ code: 'too_many', path: 'records' }] };
  const ids = new Set(input.records.map(({ sourceRecordId }) => sourceRecordId));
  if (ids.size !== input.records.length) {
    return { ok: false, reasons: [{ code: 'payload_invalid', path: 'records.sourceRecordId' }] };
  }
  const now = new Date();
  const results = await receive(
    deps.db,
    input.records.map((record) => envelope(input.source, now, input.schemaVersion, record)),
    input.actor,
  );
  return { ok: true, results, summary: summarize(results) };
}

export interface HttpReply {
  status: number;
  body: unknown;
}

const refuse = (status: number, reason: string, message: string): HttpReply => ({
  status,
  body: { error: { reason, message } },
});

/**
 * `POST /api/intake/v1/<source>`: a server sends a signed JSON batch. Order:
 * known source, size, rate limit, signature, JSON, batch shape, then the gate.
 * Nothing about the body is logged.
 */
export async function handleSignedBatch(
  deps: Deps,
  input: {
    source: string;
    body: Buffer;
    timestamp: string | undefined;
    signature: string | undefined;
  },
): Promise<HttpReply> {
  if (!isIntakeSource(input.source) || !adapterFor(input.source).signedHttp) {
    return refuse(404, 'not_found', 'There is nothing here.');
  }
  if (input.body.length > MAX_BODY_BYTES) {
    return refuse(413, 'request_too_large', 'The request is too large.');
  }
  try {
    await consumeSourceLimit(deps, input.source);
  } catch (error) {
    if (error instanceof AppError)
      return refuse(429, 'rate_limited', 'Too many requests for this source.');
    throw error;
  }
  const check = verifySignature({
    key: signingKey(deps.env.SESSION_SECRET, input.source),
    body: input.body,
    timestamp: input.timestamp,
    signature: input.signature,
  });
  if (!check.ok) return refuse(401, check.reason, 'The signature could not be verified.');
  let json: unknown;
  try {
    json = JSON.parse(input.body.toString('utf8'));
  } catch {
    return refuse(400, 'bad_json', 'The body is not JSON.');
  }
  const batch = httpBatchSchema.safeParse(json);
  if (!batch.success) {
    return {
      status: 400,
      body: {
        error: { reason: 'bad_batch', message: 'The batch does not match the schema.' },
        reasons: reasonsFromIssues(batch.error.issues),
      },
    };
  }
  const result = await submitBatch(deps, {
    source: input.source,
    schemaVersion: batch.data.schemaVersion,
    records: batch.data.records,
    actor: null,
  });
  if (!result.ok)
    return {
      status: 400,
      body: {
        error: { reason: 'bad_batch', message: 'The batch was refused.' },
        reasons: result.reasons,
      },
    };
  return { status: 202, body: { results: result.results, summary: result.summary } };
}
