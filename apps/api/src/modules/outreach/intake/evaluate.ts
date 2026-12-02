import { createHash } from 'node:crypto';
import { canonicalize, type ProspectCandidate, type Reason } from './candidate.js';
import { MAX_RECORD_BYTES, SUPPORTED_SCHEMA_VERSIONS, type IntakeEnvelope } from './envelope.js';
import { normalizeEmailStrict } from './normalize.js';
import { adapterFor } from './sources.js';

/*
 * The pure part of the gate: adapter, normalisers and checks, with no
 * database. The gate runs it before saving, and the intake CLI runs the same
 * code locally before it sends anything.
 */

/** The same hash as `contact_suppressions.email_hash` (outreach.ts `hashEmail`). */
export const hashEmail = (email: string) =>
  createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export type Evaluation =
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
