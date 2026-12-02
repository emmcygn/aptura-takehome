import { z } from 'zod';
import {
  findTerms,
  isKnownTerm,
  canonicalTag,
  normalizeTag,
} from '../../../talent/taxonomy/index.js';
import {
  educationSchema,
  experienceSchema,
  headlineSchema,
  parsedProfileSchema,
  partialDateSchema,
  summarySchema,
  tagSchema,
  yearsSchema,
  type Evidence,
  type Parsed,
  type ParsedProfile,
} from '../../../talent/types.js';
import { mentions, oneLine, quoteFinder } from './text.js';

/*
 * What a reader may return, and the checks that decide what we keep. The
 * limits here only bound the reply. `checkOutput` then applies the saved
 * Talent limits to one suggestion at a time, so one bad one can't lose the
 * rest. Keep nullable fields under the API's limit of 16.
 */

const short = z.string().max(300);
const quote = z.string().max(600);
const quoted = z.strictObject({ quote });
const term = z.strictObject({ value: short, quote });

export const cvOutputSchema = z.strictObject({
  headline: quoted.nullable(),
  summary: quoted.nullable(),
  yearsExperience: z.strictObject({ value: z.int().min(0).max(80), quote }).nullable(),
  skills: z.array(term).max(60),
  domains: z.array(term).max(20),
  credentials: z.array(term).max(20),
  experience: z
    .array(
      z.strictObject({
        title: short,
        organisation: short.nullable(),
        start: short.nullable(),
        end: short.nullable(),
        current: z.boolean(),
        quote,
      }),
    )
    .max(30),
  education: z
    .array(z.strictObject({ qualification: short, institution: short.nullable(), quote }))
    .max(15),
});
export type CvOutput = z.infer<typeof cvOutputSchema>;

/** The year, and the month if there is one, must both be in the quote. Otherwise there's no date. */
function dateIn(quoteText: string, date: string | null): string | null {
  if (date === null || !partialDateSchema.safeParse(date).success) return null;
  const [year = '', month] = date.split('-');
  if (!mentions(quoteText, year)) return null;
  if (month === undefined) return date;
  const at = new Date(Date.UTC(2000, Number(month) - 1, 1));
  const name = (style: 'long' | 'short') =>
    new Intl.DateTimeFormat('en', { month: style, timeZone: 'UTC' }).format(at);
  const names = [name('long'), name('short'), ...(month === '09' ? ['Sept'] : [])];
  const written = [
    ...names.map((text) => `${text} ${year}`),
    ...names.map((text) => `${text}. ${year}`),
    `${month}/${year}`,
    `${Number(month)}/${year}`,
    `${year}-${month}`,
  ];
  return written.some((text) => mentions(quoteText, text)) ? date : year;
}

const isCurrent = (text: string) => /\b(?:present|current|now|ongoing)\b/i.test(text);

/**
 * Keeps only what the saved CV text backs up. Every quote must be in `text`,
 * and every value must be in its own quote. For the headline and summary, the
 * value is the quote, so a model can't write anything that gets saved.
 *
 * A match only shows that the CV says it. It doesn't show that it's true, or
 * that it was understood.
 */
export function checkOutput(output: CvOutput, text: string): ParsedProfile {
  const find = quoteFinder(text);

  function keep<T>(
    schema: z.ZodType<T>,
    wanted: string,
    context: Evidence['context'],
    read: (found: string) => unknown,
  ): Parsed<T> | null {
    const evidence = find(wanted, context);
    if (evidence === null) return null;
    const value = schema.safeParse(read(evidence.quote));
    if (!value.success) return null;
    // We don't measure how clear the source is, so this never claims to.
    return { value: value.data, confidence: 0, strength: 'claimed', evidence: [evidence] };
  }

  function list<I, T>(
    items: readonly I[],
    max: number,
    read: (item: I) => Parsed<T> | null,
  ): Parsed<T>[] {
    const found = new Map<string, Parsed<T>>();
    for (const item of items) {
      const parsed = read(item);
      if (parsed === null) continue;
      const key = JSON.stringify(parsed.value);
      if (!found.has(key) && found.size < max) found.set(key, parsed);
    }
    return [...found.values()];
  }

  /** Only terms the expert could choose themselves, and only if the quote names them. */
  const known =
    (kind: 'skill' | 'domain', context: Evidence['context']) =>
    ({ value, quote: wanted }: { value: string; quote: string }) =>
      isKnownTerm(value, kind)
        ? keep(tagSchema, wanted, context, (found) => {
            const tag = canonicalTag(value, kind);
            return findTerms(found, [kind]).some(({ term: { label } }) => label === tag)
              ? tag
              : null;
          })
        : null;

  const { headline, summary, yearsExperience } = output;
  return parsedProfileSchema.parse({
    headline: headline && keep(headlineSchema, headline.quote, 'introduction', oneLine),
    summary: summary && keep(summarySchema, summary.quote, 'introduction', oneLine),
    yearsExperience:
      yearsExperience &&
      keep(yearsSchema, yearsExperience.quote, 'introduction', (found) =>
        mentions(found, String(yearsExperience.value)) && /\byears?\b/i.test(found)
          ? yearsExperience.value
          : null,
      ),
    skills: list(output.skills, 60, known('skill', 'skills')),
    domains: list(output.domains, 20, known('domain', 'other')),
    credentials: list(output.credentials, 20, (item) =>
      keep(tagSchema, item.quote, 'credentials', (found) =>
        mentions(found, item.value) ? normalizeTag(item.value) : null,
      ),
    ),
    experience: list(output.experience, 30, (item) =>
      keep(experienceSchema, item.quote, 'experience', (found) => {
        if (!mentions(found, item.title)) return null;
        const { organisation } = item;
        return {
          title: oneLine(item.title),
          organisation:
            organisation !== null && mentions(found, organisation) ? oneLine(organisation) : null,
          start: dateIn(found, item.start),
          end: dateIn(found, item.end),
          current: item.current && isCurrent(found),
        };
      }),
    ),
    education: list(output.education, 15, (item) =>
      keep(educationSchema, item.quote, 'education', (found) => {
        if (!mentions(found, item.qualification)) return null;
        const { institution } = item;
        return {
          qualification: oneLine(item.qualification),
          institution:
            institution !== null && mentions(found, institution) ? oneLine(institution) : null,
        };
      }),
    ),
  } satisfies ParsedProfile);
}
