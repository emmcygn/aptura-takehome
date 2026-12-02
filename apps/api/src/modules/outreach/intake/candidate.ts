import { z } from 'zod';
import {
  cleanText,
  nameFromParts,
  normalizeCountry,
  normalizeEmailStrict,
  normalizeLinkedinStrict,
  normalizeNpiStrict,
  normalizeOrcidStrict,
  normalizePartialDate,
  normalizePhoneE164,
  parseFullName,
  partialDateBefore,
  strictText,
  type NameParts,
} from './normalize.js';

/** Bumped when the canonical shape changes. Saved candidates carry the version they were made with. */
export const CANDIDATE_SCHEMA_VERSION = 1;

/** Every reason the gate can give. Fixed codes, so a client can act on them. */
export const REASON_CODES = [
  'payload_invalid',
  'unknown_field',
  'missing_field',
  'invalid_type',
  'too_long',
  'too_many',
  'record_too_large',
  'schema_version_unsupported',
  'source_record_id_invalid',
  'name_missing',
  'name_invalid',
  'email_invalid',
  'phone_invalid',
  'phone_country_unknown',
  'linkedin_invalid',
  'npi_invalid',
  'orcid_invalid',
  'date_invalid',
  'date_future',
  'date_order',
  'country_invalid',
  'no_identifier',
  'lawful_basis_missing',
  'consent_missing',
  'consent_refused',
  'suppressed',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** A machine-readable reason: a code and the field path. Never the value. */
export interface Reason {
  code: ReasonCode;
  path: string;
}

export const LAWFUL_BASES = ['consent', 'legitimate_interest', 'contract'] as const;
export type LawfulBasis = (typeof LAWFUL_BASES)[number];

export const CREDENTIAL_KINDS = [
  'degree',
  'license',
  'board_certification',
  'fellowship',
  'other',
] as const;

/**
 * What an adapter produces: the source's values put into canonical slots,
 * still unchecked. `from` says where each one came from in the source.
 */
export interface CandidateDraft {
  name?: {
    full?: string | null;
    given?: string | null;
    middle?: string | null;
    family?: string | null;
    prefix?: string | null;
    suffix?: string | null;
  };
  emails?: (string | null | undefined)[];
  phones?: (string | null | undefined)[];
  linkedin?: string | null;
  npi?: string | null;
  orcid?: string | null;
  jobs?: {
    organization?: string | null;
    title?: string | null;
    start?: string | null;
    end?: string | null;
    current?: boolean | null;
  }[];
  credentials?: {
    kind: (typeof CREDENTIAL_KINDS)[number];
    name: string;
    issuer?: string | null;
    region?: string | null;
  }[];
  location?: { city?: string | null; region?: string | null; country?: string | null } | null;
  specialties?: (string | null | undefined)[];
  headline?: string | null;
  notes?: string | null;
  consent?: {
    lawfulBasis?: string | null;
    consentGiven?: boolean | null;
    capturedAt?: string | null;
    noticeVersion?: string | null;
  };
}

/** Canonical field → where the adapter read it, e.g. `column:Email Address`. */
export type DraftOrigins = Partial<Record<CanonicalField, string>>;

export const CANONICAL_FIELDS = [
  'name',
  'emails',
  'phones',
  'linkedinSlug',
  'npi',
  'orcid',
  'jobs',
  'credentials',
  'location',
  'specialties',
  'headline',
  'notes',
  'consent',
] as const;
export type CanonicalField = (typeof CANONICAL_FIELDS)[number];

/** Free text written by people outside Aptura: shown as text, never followed. */
const UNTRUSTED: ReadonlySet<CanonicalField> = new Set([
  'headline',
  'notes',
  'jobs',
  'credentials',
]);

const text = (max: number) => z.string().min(1).max(max);
const partialDate = z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/);

/** The one canonical shape every source maps to. Strict: no extra keys anywhere. */
export const prospectCandidateSchema = z.strictObject({
  schemaVersion: z.literal(CANDIDATE_SCHEMA_VERSION),
  name: z.strictObject({
    full: text(250),
    given: text(100).nullable(),
    middle: text(100).nullable(),
    family: text(100).nullable(),
    prefix: text(100).nullable(),
    suffix: text(100).nullable(),
  }),
  emails: z.array(z.email().max(254)).max(5),
  phones: z
    .array(
      z.strictObject({
        e164: z.string().regex(/^\+[1-9]\d{7,14}$/),
        extension: z
          .string()
          .regex(/^\d{1,6}$/)
          .nullable(),
      }),
    )
    .max(5),
  linkedinSlug: z
    .string()
    .regex(/^[a-z0-9-]{3,100}$/)
    .nullable(),
  npi: z
    .string()
    .regex(/^\d{10}$/)
    .nullable(),
  orcid: z
    .string()
    .regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/)
    .nullable(),
  jobs: z
    .array(
      z.strictObject({
        organization: text(200),
        title: text(200).nullable(),
        start: partialDate.nullable(),
        end: partialDate.nullable(),
        current: z.boolean(),
      }),
    )
    .max(20),
  credentials: z
    .array(
      z.strictObject({
        kind: z.enum(CREDENTIAL_KINDS),
        name: text(200),
        issuer: text(200).nullable(),
        region: text(100).nullable(),
      }),
    )
    .max(20),
  location: z
    .strictObject({
      city: text(100).nullable(),
      region: text(100).nullable(),
      country: z
        .string()
        .regex(/^[A-Z]{2}$/)
        .nullable(),
    })
    .nullable(),
  specialties: z.array(text(60)).max(20),
  headline: text(300).nullable(),
  notes: text(2000).nullable(),
  consent: z.strictObject({
    lawfulBasis: z.enum(LAWFUL_BASES),
    consentGiven: z.boolean().nullable(),
    capturedAt: z.iso.datetime({ offset: true }).nullable(),
    noticeVersion: text(40).nullable(),
  }),
  provenance: z.partialRecord(
    z.enum(CANONICAL_FIELDS),
    z.strictObject({ from: text(120), adapter: text(60), untrusted: z.boolean() }),
  ),
});
export type ProspectCandidate = z.infer<typeof prospectCandidateSchema>;

export type CanonicalResult =
  { ok: true; candidate: ProspectCandidate } | { ok: false; reasons: Reason[] };

const MAX_LIST = 5;

/**
 * Normalises and checks a draft. Collects every reason rather than stopping
 * at the first, so ops can fix a record in one pass.
 */
export function canonicalize(
  draft: CandidateDraft,
  input: {
    adapter: string;
    origins: DraftOrigins;
    defaultLawfulBasis: LawfulBasis | null;
    today?: Date;
  },
): CanonicalResult {
  const reasons: Reason[] = [];
  const add = (code: string, path: string) => reasons.push({ code: code as ReasonCode, path });
  const today = input.today ?? new Date();

  // Location first: it decides how national phone numbers are read.
  let location: ProspectCandidate['location'] = null;
  if (draft.location) {
    const city = draft.location.city ? cleanText(draft.location.city, 100) : null;
    const region = draft.location.region ? cleanText(draft.location.region, 100) : null;
    let country: string | null = null;
    if (draft.location.country) {
      const result = normalizeCountry(draft.location.country);
      if (result.ok) country = result.value;
      else add(result.code, 'location.country');
    }
    if (city || region || country) location = { city, region, country };
  }

  let name: NameParts | null = null;
  const n = draft.name ?? {};
  const named = n.given || n.family ? nameFromParts(n) : parseFullName(n.full ?? '');
  if (named.ok) {
    name = named.value;
    if (name.full.length > 250) add('name_invalid', 'name');
  } else add(named.code, 'name');

  const emails: string[] = [];
  (draft.emails ?? []).forEach((value, index) => {
    if (value == null || value.trim() === '') return;
    const result = normalizeEmailStrict(value);
    if (result.ok) {
      if (!emails.includes(result.value)) emails.push(result.value);
    } else add(result.code, `emails.${index}`);
  });
  if (emails.length > MAX_LIST) add('too_many', 'emails');

  const phones: ProspectCandidate['phones'] = [];
  (draft.phones ?? []).forEach((value, index) => {
    if (value == null || value.trim() === '') return;
    const result = normalizePhoneE164(value, location?.country ?? 'US');
    if (result.ok) {
      if (!phones.some((phone) => phone.e164 === result.value.e164)) phones.push(result.value);
    } else add(result.code, `phones.${index}`);
  });
  if (phones.length > MAX_LIST) add('too_many', 'phones');

  const identifier = <T>(
    value: string | null | undefined,
    fn: (v: string) => { ok: true; value: T } | { ok: false; code: string },
    path: string,
  ): T | null => {
    if (value == null || value.trim() === '') return null;
    const result = fn(value);
    if (result.ok) return result.value;
    add(result.code, path);
    return null;
  };
  const linkedinSlug = identifier(draft.linkedin, normalizeLinkedinStrict, 'linkedin');
  const npi = identifier(draft.npi, normalizeNpiStrict, 'npi');
  const orcid = identifier(draft.orcid, normalizeOrcidStrict, 'orcid');

  const jobs: ProspectCandidate['jobs'] = [];
  (draft.jobs ?? []).forEach((job, index) => {
    const path = `jobs.${index}`;
    const organization = job.organization ? strictText(job.organization, 200) : null;
    if (organization === null || !organization.ok || organization.value === null) {
      add(
        organization && !organization.ok ? organization.code : 'missing_field',
        `${path}.organization`,
      );
      return;
    }
    const title = job.title ? strictText(job.title, 200) : null;
    if (title && !title.ok) add(title.code, `${path}.title`);
    const date = (value: string | null | undefined, key: 'start' | 'end') => {
      if (value == null || value.trim() === '') return null;
      const result = normalizePartialDate(value, today);
      if (result.ok) return result.value;
      add(result.code, `${path}.${key}`);
      return null;
    };
    const start = date(job.start, 'start');
    const end = date(job.end, 'end');
    const current = job.current ?? (end === null && start !== null);
    if (start && end && !partialDateBefore(start, end)) add('date_order', `${path}.end`);
    if (current && end !== null) add('date_order', `${path}.current`);
    jobs.push({
      organization: organization.value,
      title: title?.ok ? title.value : null,
      start,
      end,
      current,
    });
  });
  if (jobs.length > 20) add('too_many', 'jobs');

  const credentials: ProspectCandidate['credentials'] = [];
  (draft.credentials ?? []).forEach((credential, index) => {
    const credentialName = cleanText(credential.name, 300);
    if (credentialName === null) return add('missing_field', `credentials.${index}.name`);
    if (credentialName.length > 200) return add('too_long', `credentials.${index}.name`);
    credentials.push({
      kind: credential.kind,
      name: credentialName,
      issuer: credential.issuer ? cleanText(credential.issuer, 200) : null,
      region: credential.region ? cleanText(credential.region, 100) : null,
    });
  });
  if (credentials.length > 20) add('too_many', 'credentials');

  const specialties = [
    ...new Set(
      (draft.specialties ?? [])
        .map((value) => (value ? cleanText(value, 60)?.toLowerCase() : null))
        .filter((value): value is string => value != null),
    ),
  ].sort();
  if (specialties.length > 20) add('too_many', 'specialties');

  const free = (value: string | null | undefined, max: number, path: string) => {
    if (value == null) return null;
    const result = strictText(value, max);
    if (result.ok) return result.value;
    add(result.code, path);
    return null;
  };
  const headline = free(draft.headline, 300, 'headline');
  const notes = free(draft.notes, 2000, 'notes');

  const c = draft.consent ?? {};
  const basis = c.lawfulBasis ?? input.defaultLawfulBasis;
  let lawfulBasis: LawfulBasis | null = null;
  if (basis == null || basis === '') add('lawful_basis_missing', 'consent.lawfulBasis');
  else if (!(LAWFUL_BASES as readonly string[]).includes(basis))
    add('invalid_type', 'consent.lawfulBasis');
  else lawfulBasis = basis as LawfulBasis;
  let capturedAt: string | null = null;
  if (c.capturedAt) {
    const parsed = z.iso.datetime({ offset: true }).safeParse(c.capturedAt);
    if (!parsed.success) add('date_invalid', 'consent.capturedAt');
    else if (new Date(parsed.data) > today) add('date_future', 'consent.capturedAt');
    else capturedAt = new Date(parsed.data).toISOString();
  }
  if (c.consentGiven === false) add('consent_refused', 'consent.consentGiven');
  else if (lawfulBasis === 'consent' && (c.consentGiven !== true || capturedAt === null)) {
    add('consent_missing', 'consent');
  }

  if (
    emails.length + phones.length === 0 &&
    linkedinSlug === null &&
    npi === null &&
    orcid === null
  ) {
    // A name alone can only fuzzy-match, so it could merge two different people.
    add('no_identifier', 'emails');
  }

  if (reasons.length > 0 || name === null || lawfulBasis === null)
    return { ok: false, reasons: dedupeReasons(reasons) };

  const provenance: ProspectCandidate['provenance'] = {};
  const present: Record<CanonicalField, boolean> = {
    name: true,
    emails: emails.length > 0,
    phones: phones.length > 0,
    linkedinSlug: linkedinSlug !== null,
    npi: npi !== null,
    orcid: orcid !== null,
    jobs: jobs.length > 0,
    credentials: credentials.length > 0,
    location: location !== null,
    specialties: specialties.length > 0,
    headline: headline !== null,
    notes: notes !== null,
    consent: true,
  };
  for (const field of CANONICAL_FIELDS) {
    if (!present[field]) continue;
    provenance[field] = {
      from: (input.origins[field] ?? (field === 'consent' ? 'adapter-default' : 'payload')).slice(
        0,
        120,
      ),
      adapter: input.adapter,
      untrusted: UNTRUSTED.has(field),
    };
  }

  const candidate = {
    schemaVersion: CANDIDATE_SCHEMA_VERSION,
    name,
    emails,
    phones,
    linkedinSlug,
    npi,
    orcid,
    jobs,
    credentials,
    location,
    specialties,
    headline,
    notes,
    consent: {
      lawfulBasis,
      consentGiven: c.consentGiven ?? null,
      capturedAt,
      noticeVersion: c.noticeVersion ? cleanText(c.noticeVersion, 40) : null,
    },
    provenance,
  } satisfies ProspectCandidate;
  // The last word: whatever the normalisers let through must fit the canonical schema.
  const checked = prospectCandidateSchema.safeParse(candidate);
  if (!checked.success) {
    return {
      ok: false,
      reasons: dedupeReasons(
        checked.error.issues.map((issue) => ({
          code: 'invalid_type' as const,
          path: issue.path.join('.'),
        })),
      ),
    };
  }
  return { ok: true, candidate: checked.data };
}

function dedupeReasons(reasons: Reason[]): Reason[] {
  const seen = new Set<string>();
  return reasons.filter((reason) => {
    const key = `${reason.code}@${reason.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Turns zod issues from an adapter's raw-shape check into reasons. Paths only, never values. */
export function reasonsFromIssues(issues: readonly z.core.$ZodIssue[], prefix = ''): Reason[] {
  const out: Reason[] = [];
  for (const issue of issues) {
    const base = [prefix, ...issue.path.map(String)].filter(Boolean).join('.');
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys)
        out.push({ code: 'unknown_field', path: [base, safeKey(key)].filter(Boolean).join('.') });
    } else if (issue.code === 'too_big') {
      const code =
        issue.origin === 'array'
          ? 'too_many'
          : issue.origin === 'string'
            ? 'too_long'
            : 'invalid_type';
      out.push({ code, path: base || '(root)' });
    } else if (issue.code === 'invalid_type' && issue.input === undefined) {
      out.push({ code: 'missing_field', path: base || '(root)' });
    } else {
      out.push({ code: 'invalid_type', path: base || '(root)' });
    }
  }
  return dedupeReasons(out);
}

/** Unknown key names come from the sender: keep them short and printable before saving. */
export function safeKey(key: string): string {
  const cleaned = key.replace(/[^\w .:-]/g, '?').slice(0, 60);
  return cleaned.length === 0 ? '?' : cleaned;
}
