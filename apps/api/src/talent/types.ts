import { z } from 'zod';

/*
 * What the Talent modules (profiles, matching, search) share. Modules cannot
 * import each other, so shared Talent code lives in this folder. Nothing here
 * writes to the database.
 */

export const EVIDENCE_CONTEXTS = [
  'introduction',
  'skills',
  'experience',
  'credentials',
  'education',
  'references',
  'courses',
  'other',
] as const;
export type EvidenceContext = (typeof EVIDENCE_CONTEXTS)[number];

/** `start` and `end` are positions in the saved CV text: `text.slice(start, end) === quote`. */
export const evidenceSchema = z
  .strictObject({
    start: z.int().nonnegative(),
    end: z.int().positive(),
    quote: z.string().min(1).max(240),
    context: z.enum(EVIDENCE_CONTEXTS),
  })
  .refine(({ start, end, quote }) => end - start === quote.length, 'quote length');
export type Evidence = z.infer<typeof evidenceSchema>;

/**
 * `claimed`: the CV lists this skill or domain.
 * `attributed`: the CV clearly gives this headline, degree or credential.
 * Older parsers also used it for work, but it never makes a fact score.
 */
export const FACT_STRENGTHS = ['attributed', 'claimed'] as const;
export type FactStrength = (typeof FACT_STRENGTHS)[number];

/** `YYYY` or `YYYY-MM`: no more precise than the CV. */
export const partialDateSchema = z.string().regex(/^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/);

export const experienceSchema = z.strictObject({
  title: z.string().min(1).max(200),
  organisation: z.string().min(1).max(200).nullable(),
  start: partialDateSchema.nullable(),
  end: partialDateSchema.nullable(),
  current: z.boolean(),
});
export type Experience = z.infer<typeof experienceSchema>;

export const educationSchema = z.strictObject({
  qualification: z.string().min(1).max(200),
  institution: z.string().min(1).max(200).nullable(),
});
export type Education = z.infer<typeof educationSchema>;

/** A tag exactly as it is saved: lower-case, trimmed, single spaces. */
export const tagSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((tag) => tag === tag.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' '), 'tag');
export const headlineSchema = z.string().min(1).max(200);
export const summarySchema = z.string().min(1).max(600);
export const yearsSchema = z.int().min(0).max(80);

const parsed = <T extends z.ZodType>(value: T) =>
  z.strictObject({
    value,
    /** How clear the source is, not how likely the fact is to be true. */
    confidence: z.number().min(0).max(1),
    strength: z.enum(FACT_STRENGTHS),
    evidence: z.array(evidenceSchema).min(1).max(5),
  });

/** What a parser returns for one CV. Every value is backed by a quote. */
export const parsedProfileSchema = z.strictObject({
  headline: parsed(headlineSchema).nullable(),
  summary: parsed(summarySchema).nullable(),
  yearsExperience: parsed(yearsSchema).nullable(),
  skills: z.array(parsed(tagSchema)).max(100),
  domains: z.array(parsed(tagSchema)).max(30),
  credentials: z.array(parsed(tagSchema)).max(30),
  experience: z.array(parsed(experienceSchema)).max(50),
  education: z.array(parsed(educationSchema)).max(20),
});
export type ParsedProfile = z.infer<typeof parsedProfileSchema>;
export interface Parsed<T> {
  value: T;
  confidence: number;
  strength: FactStrength;
  evidence: Evidence[];
}

/** How much of the document the saved text covers. */
export const coverageSchema = z.strictObject({
  /** Null for DOCX and text files. */
  pages: z.int().positive().nullable(),
  /** Pages we could not read reliably, such as scans. Their text is not used. */
  unreadablePages: z.array(z.int().positive()).max(30),
  partial: z.boolean(),
});
export type Coverage = z.infer<typeof coverageSchema>;

/** Why a file itself cannot be read. Trying the same file again will not help, except `timeout`. */
export const EXTRACT_FAILURES = [
  'no_text',
  'encrypted',
  'corrupt',
  'type_mismatch',
  'too_large',
  'too_many_pages',
  'timeout',
] as const;
export type ExtractFailure = (typeof EXTRACT_FAILURES)[number];

/**
 * A form feed separates blocks that must not be read as one sentence: pages,
 * columns, table cells and sections. Newlines separate lines inside a block.
 */
export const BLOCK_BREAK = '\f';

export type ExtractResult =
  | { ok: true; text: string; coverage: Coverage; truncated: boolean }
  | { ok: false; code: ExtractFailure };

/* ---- Facts on the live profile ---- */

export const PROFILE_FIELDS = [
  'headline',
  'summary',
  'years_experience',
  'skills',
  'domains',
  'credentials',
  'experience',
  'education',
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

/** `unknown`: the value was already there and we cannot say where it came from. */
export const FACT_ORIGINS = ['cv', 'expert', 'unknown'] as const;
export type FactOrigin = (typeof FACT_ORIGINS)[number];

export const factSourceSchema = z
  .strictObject({
    origin: z.enum(FACT_ORIGINS),
    /** The parse the evidence positions refer to. */
    parseId: z.uuid().nullable(),
    /** When the expert confirmed it. */
    checkedAt: z.iso.datetime().nullable(),
    /** When the expert removed it. Then it never counts, and only they can see it. */
    removedAt: z.iso.datetime().optional(),
    confidence: z.number().min(0).max(1).nullable(),
    strength: z.enum(FACT_STRENGTHS),
    evidence: z.array(evidenceSchema).max(5),
  })
  .refine(
    ({ checkedAt, removedAt }) => checkedAt === null || removedAt === undefined,
    'confirmed and removed',
  )
  .refine(({ origin, parseId }) => (origin === 'cv' ? parseId !== null : true), 'cv source')
  .refine(({ parseId, evidence }) => evidence.length === 0 || parseId !== null, 'evidence source');
export type FactSource = z.infer<typeof factSourceSchema>;
export interface Sourced<T> {
  value: T;
  source: FactSource;
}
export type SourcedTag = Sourced<string>;

const sourced = <T extends z.ZodType>(value: T) =>
  z.strictObject({ value, source: factSourceSchema });

/** The saved shape of each profile field. `null` or `[]` means there is no value. */
export const profileFieldSchemas = {
  headline: sourced(headlineSchema).nullable(),
  summary: sourced(summarySchema).nullable(),
  years_experience: sourced(yearsSchema).nullable(),
  skills: z.array(sourced(tagSchema)).max(100),
  domains: z.array(sourced(tagSchema)).max(30),
  credentials: z.array(sourced(tagSchema)).max(30),
  experience: z.array(sourced(experienceSchema)).max(50),
  education: z.array(sourced(educationSchema)).max(20),
} as const satisfies Record<ProfileField, z.ZodType>;

export type ProfileValues = {
  [Field in ProfileField]: z.infer<(typeof profileFieldSchemas)[Field]>;
};

/**
 * Only facts the expert entered, or confirmed from their CV, can count. CV text
 * never counts by itself, whatever its strength, and nor do unknown sources.
 * Everything that uses facts to rank, filter or check people must use this.
 */
export function countsTowardsScore({ source }: { source: FactSource }): boolean {
  if (source.removedAt !== undefined) return false;
  return source.origin === 'expert' || (source.origin === 'cv' && source.checkedAt !== null);
}
