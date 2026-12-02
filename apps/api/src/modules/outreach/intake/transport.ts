import type { Env } from '@aptura/config';
import type { Db, IntakePartnerKey, IntakeSource } from '@aptura/db';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { consumeRateLimit } from '../../../core/rate-limit.js';
import type { Reason } from './candidate.js';
import { receive, type GateOutcome } from './gate.js';
import { reasonsFromIssues } from './candidate.js';
import {
  httpBatchSchema,
  MAX_BATCH_RECORDS,
  MAX_BODY_BYTES,
  type IntakeEnvelope,
} from './envelope.js';
import type { IntakeKeyUseOutcome } from './key-outcomes.js';
import { keyForRequest, recordKeyUse } from './partner-keys.js';
import { partnerRecordStatus } from './queries.js';
import { adapterFor, isIntakeSource } from './sources.js';
import { verifySignature } from './signature.js';

export { csvRecords } from './csv-records.js';

/*
 * Transports turn what arrives (a signed HTTP body, CSV text, a form) into
 * envelopes for the gate. They own the request-level rules: payload size,
 * batch size, the per-source rate limit and, for HTTP, the signature.
 */

export type BatchResult =
  | { ok: true; results: GateOutcome[]; summary: Record<string, number> }
  | { ok: false; reasons: Reason[] };

type Deps = {
  db: Db;
  env: Pick<Env, 'SESSION_SECRET' | 'NODE_ENV' | 'INTAKE_KEY_ENCRYPTION_KEY'>;
};

/** Requests per minute for one partner key, under the source's own limit. */
export const KEY_RATE_LIMIT = { limit: 60, windowSeconds: 60 } as const;
/** Status reads per minute for one key: a CLI polls while the worker imports. */
export const KEY_STATUS_RATE_LIMIT = { limit: 120, windowSeconds: 60 } as const;

export async function consumeKeyLimit(
  deps: Deps,
  key: Pick<IntakePartnerKey, 'id'>,
  limit: { limit: number; windowSeconds: number } = KEY_RATE_LIMIT,
  name = 'intake.key',
) {
  await consumeRateLimit(deps, { name, ...limit }, [key.id]);
}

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

/** The one answer for a key that is unknown, revoked, expired or for another source. */
export const KEY_INVALID_REPLY: HttpReply = refuse(
  401,
  'key_invalid',
  'The key is unknown, revoked or expired.',
);

interface SignedRequest {
  source: string;
  body: Buffer;
  keyId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

type Authenticated =
  { ok: true; source: IntakeSource; key: IntakePartnerKey } | { ok: false; reply: HttpReply };

/**
 * Order: known source, size, key, signature. The key is checked before the
 * rate limits so a stranger who knows a key ID cannot spend a partner's quota.
 */
async function authenticate(deps: Deps, input: SignedRequest): Promise<Authenticated> {
  if (!isIntakeSource(input.source)) {
    return { ok: false, reply: refuse(404, 'not_found', 'There is nothing here.') };
  }
  if (input.body.length > MAX_BODY_BYTES) {
    return { ok: false, reply: refuse(413, 'request_too_large', 'The request is too large.') };
  }
  const found = await keyForRequest(deps, { keyId: input.keyId, source: input.source });
  if (!found.ok) {
    return {
      ok: false,
      reply:
        found.reason === 'partner_keys_unconfigured'
          ? refuse(503, 'partner_keys_unconfigured', 'Partner keys are not set up here.')
          : KEY_INVALID_REPLY,
    };
  }
  const check = verifySignature({
    secret: found.secret,
    body: input.body,
    timestamp: input.timestamp,
    signature: input.signature,
  });
  if (!check.ok) {
    return { ok: false, reply: refuse(401, check.reason, 'The signature could not be verified.') };
  }
  return { ok: true, source: input.source, key: found.key };
}

async function withinLimits(work: () => Promise<void>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'TOO_MANY_REQUESTS') return false;
    throw error;
  }
}

const RATE_LIMITED = refuse(429, 'rate_limited', 'Too many requests for this key or source.');

/**
 * A JSON batch body for one source, from a caller already checked: a partner
 * key, or ops. Parses, checks the batch shape, then runs the gate.
 */
export async function acceptJsonBatch(
  deps: Deps,
  input: { source: IntakeSource; body: Buffer; actor: { id: string } | null },
): Promise<HttpReply> {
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
    actor: input.actor,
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

/**
 * `POST /api/intake/v1/<source>`: a partner sends a signed JSON batch with its
 * key. Every source takes HTTP once ops has made a key for it. Nothing about
 * the body is logged; each authenticated request is counted on the key and
 * written to the audit trail.
 */
export async function handleSignedBatch(deps: Deps, input: SignedRequest): Promise<HttpReply> {
  const auth = await authenticate(deps, input);
  if (!auth.ok) return auth.reply;
  const { key, source } = auth;
  let reply: HttpReply;
  let outcome: IntakeKeyUseOutcome;
  const allowed = await withinLimits(async () => {
    await consumeKeyLimit(deps, key);
    await consumeSourceLimit(deps, source);
  });
  if (!allowed) {
    reply = RATE_LIMITED;
    outcome = 'rate_limited';
  } else {
    reply = await acceptJsonBatch(deps, { source, body: input.body, actor: null });
    outcome = reply.status === 202 ? 'batch_accepted' : 'batch_refused';
  }
  await recordKeyUse(deps.db, key, outcome);
  return reply;
}

const statusRequestSchema = z.strictObject({
  sourceRecordIds: z
    .array(z.string().regex(/^[\x21-\x7e]{1,200}$/))
    .min(1)
    .max(MAX_BATCH_RECORDS),
});

/**
 * `POST /api/intake/v1/<source>/status`: what became of records this source
 * sent, by the partner's own record IDs. Signed like a batch, so only a key
 * for the source can ask, and it learns statuses and a merged flag only.
 */
export async function handleSignedStatus(deps: Deps, input: SignedRequest): Promise<HttpReply> {
  const auth = await authenticate(deps, input);
  if (!auth.ok) return auth.reply;
  const { key, source } = auth;
  const allowed = await withinLimits(() =>
    consumeKeyLimit(deps, key, KEY_STATUS_RATE_LIMIT, 'intake.key_status'),
  );
  if (!allowed) {
    await recordKeyUse(deps.db, key, 'rate_limited');
    return RATE_LIMITED;
  }
  let json: unknown;
  try {
    json = JSON.parse(input.body.toString('utf8'));
  } catch {
    await recordKeyUse(deps.db, key, 'batch_refused');
    return refuse(400, 'bad_json', 'The body is not JSON.');
  }
  const request = statusRequestSchema.safeParse(json);
  if (!request.success) {
    await recordKeyUse(deps.db, key, 'batch_refused');
    return {
      status: 400,
      body: {
        error: { reason: 'bad_request', message: 'Send {"sourceRecordIds": [...]}.' },
        reasons: reasonsFromIssues(request.error.issues),
      },
    };
  }
  const records = await partnerRecordStatus(deps.db, source, request.data.sourceRecordIds);
  await recordKeyUse(deps.db, key, 'status_read');
  return { status: 200, body: { records } };
}
