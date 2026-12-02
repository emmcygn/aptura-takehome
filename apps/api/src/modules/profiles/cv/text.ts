import { BLOCK_BREAK, type Evidence } from '../../../talent/types.js';

/*
 * Turning a file's text into the text we save, and finding a quote in it.
 *
 * The same small clean-up is used on the CV and on each quote:
 * 1. Unicode NFC, so "é" matches however it was typed. Not NFKC, which would
 *    turn "10²" into "102".
 * 2. The Latin ligatures PDFs use, such as "ﬁ", become plain letters.
 * 3. Soft hyphens, zero-width spaces and byte order marks are removed.
 * 4. Other control characters become spaces.
 * When searching, each run of spaces and line breaks also counts as one space.
 *
 * Nothing else changes. Letter case, punctuation, accents, digits, real hyphens
 * and word order must match exactly, so a close match is never accepted. A
 * quote can't cross a form feed, which separates pages.
 */

const LIGATURES: Readonly<Record<string, string>> = {
  ﬀ: 'ff',
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
  ﬅ: 'st',
  ﬆ: 'st',
};

function clean(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[ﬀ-ﬆ]/g, (ligature) => LIGATURES[ligature] ?? ligature)
    .replace(/[\u00ad\u200b\ufeff]/g, '')
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n')
    .replace(/[^\S\n\f]|(?![\n\f])\p{Cc}/gu, ' ');
}

/**
 * Removes most email addresses, links and phone numbers. None of them are
 * needed, so they're never saved here or sent to a model. Best effort only:
 * names, addresses and unusual formats stay.
 */
function removeContacts(text: string): string {
  return text
    .replace(/[^\s@<>()]{1,64}@[^\s@<>()]{1,255}\.[\p{L}]{2,24}/gu, '[removed]')
    .replace(
      /(?:https?:\/\/|www\.|(?:[a-z]{2,3}\.)?linkedin\.com\/|github\.com\/)\S+/giu,
      '[removed]',
    )
    .replace(/(?<![\p{L}\p{N}])\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/gu, '[removed]')
    .replace(/(?<![\p{L}\p{N}])(?:\+|\(?0)[\d(). -]{8,24}\d(?!\d)/gu, '[removed]');
}

/** The text we save, send and check quotes against. */
export function cleanCvText(raw: string): string {
  return removeContacts(clean(raw))
    .replace(/ +/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split(BLOCK_BREAK)
    .map((block) => block.trim())
    .filter((block) => block !== '')
    .join(BLOCK_BREAK);
}

/** One space for each run of spaces and line breaks. `starts` maps back to `text`. */
function collapse(text: string): { value: string; starts: number[] } {
  let value = '';
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    const isSpace = char === ' ' || char === '\n';
    if (isSpace && value.endsWith(' ')) continue;
    value += isSpace ? ' ' : char;
    starts.push(i);
  }
  return { value, starts };
}

const WORD = /[\p{L}\p{N}\p{M}_]/u;
/** "C" isn't in "C++" or "C#". */
const WORD_OR_SYMBOL = /[\p{L}\p{N}\p{M}_+#]/u;

/** True if `value.slice(start, end)` isn't part of a longer word. */
function isWhole(value: string, start: number, end: number): boolean {
  const points = (text: string) => [...text];
  const first = points(value.slice(start, start + 2))[0] ?? '';
  const last = points(value.slice(Math.max(start, end - 2), end)).at(-1) ?? '';
  const before = points(value.slice(Math.max(0, start - 2), start)).at(-1) ?? '';
  const after = points(value.slice(end, end + 2))[0] ?? '';
  return !(
    (WORD.test(first) && WORD.test(before)) ||
    (WORD.test(last) && WORD_OR_SYMBOL.test(after)) ||
    // A combining mark belongs to the letter before it.
    /\p{M}/u.test(after)
  );
}

function findWhole(value: string, wanted: string): number {
  for (let at = value.indexOf(wanted); at !== -1; at = value.indexOf(wanted, at + 1)) {
    if (isWhole(value, at, at + wanted.length)) return at;
  }
  return -1;
}

export const MIN_QUOTE = 3;
export const MAX_QUOTE = 240;

/** Makes a function that finds an exact quote in saved CV text. It returns null if it isn't there. */
export function quoteFinder(
  text: string,
): (quote: string, context: Evidence['context']) => Evidence | null {
  const { value, starts } = collapse(text);
  return (quote, context) => {
    const wanted = collapse(clean(quote)).value.trim();
    if (wanted.length < MIN_QUOTE || wanted.length > MAX_QUOTE) return null;
    if (wanted.includes(BLOCK_BREAK) || !/[\p{L}\p{N}]/u.test(wanted)) return null;
    if (wanted.includes('[removed]')) return null;
    const at = findWhole(value, wanted);
    if (at === -1) return null;
    const start = starts[at];
    const last = starts[at + wanted.length - 1];
    if (start === undefined || last === undefined) return null;
    const exact = text.slice(start, last + 1);
    if (exact.length > MAX_QUOTE) return null;
    return { start, end: last + 1, quote: exact, context };
  };
}

export const oneLine = (text: string): string => collapse(text).value.trim();

/** True if the quote contains this value as whole words. Only letter case may differ. */
export function mentions(quote: string, value: string): boolean {
  const wanted = oneLine(clean(value)).toLowerCase();
  return wanted !== '' && findWhole(oneLine(quote).toLowerCase(), wanted) !== -1;
}
