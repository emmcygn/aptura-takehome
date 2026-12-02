import type { IntakeSource, ProspectSourceKind } from '@aptura/db';
import type { z } from 'zod';
import {
  reasonsFromIssues,
  safeKey,
  type CandidateDraft,
  type DraftOrigins,
  type LawfulBasis,
  type Reason,
} from './candidate.js';

export type AdapterResult =
  | {
      ok: true;
      draft: CandidateDraft;
      origins: DraftOrigins;
      stripped: string[];
      /** Unknown fields under `refuse`: the record is quarantined, with every other reason too. */
      refused?: Reason[];
    }
  | { ok: false; reasons: Reason[] };

/**
 * One source. To add a source, write one of these in `adapters/` and list it
 * in `sources.ts` (and add the source name to `INTAKE_SOURCES`).
 */
export interface IntakeAdapter {
  source: IntakeSource;
  /** Saved in provenance, e.g. `linkedin_export@1`. Bump it when the mapping changes. */
  version: string;
  label: string;
  description: string;
  /** Which W1 source kind its records count as, for survivorship. */
  prospectSourceKind: ProspectSourceKind;
  /** `refuse` quarantines a record with any field the adapter does not know; `strip` drops it and notes the name. */
  unknownFields: 'refuse' | 'strip';
  /** Used when a record does not state its own lawful basis. Null means it must. */
  defaultLawfulBasis: LawfulBasis | null;
  /** Requests per window, for this source as a whole. */
  rateLimit: { limit: number; windowSeconds: number };
  /** Whether servers may post to `/api/intake/v1/<source>` with an HMAC signature. */
  signedHttp: boolean;
  /** How ops sends records: JSON records, or CSV text split into rows. */
  format: 'json' | 'csv';
  /** Raw payload → draft. Must not throw. */
  map(payload: unknown): AdapterResult;
  /** Made-up payloads for the ops test-send form: one that passes, one that is quarantined. */
  samples: { valid: unknown; invalid: unknown };
}

/**
 * Checks a raw payload with the adapter's zod shape, honouring its
 * unknown-field policy. The schema must be a `z.object` (not strict); this
 * finds unknown keys itself, at the top level and one level down.
 */
export function readPayload<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  policy: 'refuse' | 'strip',
  knownNested: Readonly<Record<string, readonly string[]>> = {},
  known?: readonly string[],
):
  { ok: true; value: T; stripped: string[]; refused: Reason[] } | { ok: false; reasons: Reason[] } {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, reasons: [{ code: 'payload_invalid', path: '(root)' }] };
  }
  const unknown: string[] = [];
  const topKnown = known ?? Object.keys((schema as unknown as { shape?: object }).shape ?? {});
  for (const key of Object.keys(payload)) {
    if (!topKnown.includes(key)) unknown.push(safeKey(key));
  }
  for (const [parent, keys] of Object.entries(knownNested)) {
    const value = (payload as Record<string, unknown>)[parent];
    const items = Array.isArray(value) ? value : [value];
    items.forEach((item, index) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return;
      for (const key of Object.keys(item)) {
        if (!keys.includes(key)) {
          unknown.push(`${parent}${Array.isArray(value) ? `.${index}` : ''}.${safeKey(key)}`);
        }
      }
    });
  }
  const reasons: Reason[] =
    policy === 'refuse' ? unknown.map((path) => ({ code: 'unknown_field' as const, path })) : [];
  const parsed = schema.safeParse(payload);
  if (!parsed.success)
    return { ok: false, reasons: [...reasons, ...reasonsFromIssues(parsed.error.issues)] };
  // The shape is readable, so the caller can still find every other problem in one pass.
  return {
    ok: true,
    value: parsed.data,
    stripped: policy === 'strip' ? unknown : [],
    refused: reasons,
  };
}

/** Splits `a; b, c` lists from flat sources. */
export function splitList(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(/[;|]/)
    .map((part) => part.trim())
    .filter(Boolean);
}
