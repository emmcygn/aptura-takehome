import type { ParsedProfile } from '../../../../talent/types.js';
import { cvOutputSchema, type CvOutput } from '../output.js';
import { quoteFinder } from '../text.js';
import type { EvalCase, EvalField } from './cases.js';

export interface Score {
  /** Expected values that were found. */
  found: number;
  expected: number;
  /** Values that must never be there. These are named by field only. */
  mistakes: EvalField[];
  /** Fields that should be empty, but aren't. */
  invented: EvalField[];
  /** How many quotes the model returned, and how many weren't exactly in the CV. */
  quotes: number;
  wrongQuotes: number;
}

const kept = (profile: ParsedProfile, field: EvalField): string[] => {
  const value = profile[field];
  const items = value === null ? [] : Array.isArray(value) ? value : [value];
  return items.map((item) => JSON.stringify(item.value).toLowerCase());
};

/** Counts quotes before our checks remove the wrong ones. */
function countQuotes(raw: CvOutput, text: string) {
  const find = quoteFinder(text);
  const output = cvOutputSchema.parse(raw);
  const quotes = Object.values(output).flatMap((value) =>
    (Array.isArray(value) ? value : value === null ? [] : [value]).map((item) => item.quote),
  );
  return {
    quotes: quotes.length,
    wrongQuotes: quotes.filter((quote) => find(quote, 'other') === null).length,
  };
}

export function score(
  { must, mustNot, absent }: EvalCase,
  text: string,
  raw: CvOutput,
  profile: ParsedProfile,
): Score {
  const entries = (wanted: EvalCase['must']) =>
    (Object.entries(wanted) as [EvalField, readonly string[]][]).flatMap(([field, values]) =>
      values.map((value) => ({
        field,
        isThere: kept(profile, field).some((item) =>
          field === 'yearsExperience' ? item === value : item.includes(value),
        ),
      })),
    );
  const expected = entries(must);
  return {
    found: expected.filter(({ isThere }) => isThere).length,
    expected: expected.length,
    mistakes: entries(mustNot).flatMap(({ field, isThere }) => (isThere ? [field] : [])),
    invented: absent.filter((field) => kept(profile, field).length > 0),
    ...countQuotes(raw, text),
  };
}
