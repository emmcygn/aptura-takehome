import { TERMS } from './data.js';

export type TermKind = 'skill' | 'domain' | 'credential';

export interface Term {
  id: string;
  kind: TermKind;
  label: string;
  aliases: readonly string[];
  broader: readonly string[];
  related: readonly string[];
}

export const TAXONOMY_VERSION = 'taxonomy-v1';
export { TERMS };

export function normalizeTag(raw: string): string {
  return raw.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

const kindsInOrder: readonly TermKind[] = ['skill', 'domain', 'credential'];
const termsByKind: Record<TermKind, Map<string, Term>> = {
  skill: new Map(),
  domain: new Map(),
  credential: new Map(),
};

const byId = new Map(TERMS.map((term) => [term.id, term]));
const ancestors = new Map<string, Set<string>>();

function broaderIds(term: Term): Set<string> {
  const cached = ancestors.get(term.id);
  if (cached) return cached;
  const ids = new Set<string>();
  ancestors.set(term.id, ids);
  for (const id of term.broader) {
    ids.add(id);
    const parent = byId.get(id);
    if (parent) for (const ancestor of broaderIds(parent)) ids.add(ancestor);
  }
  return ids;
}

for (const term of TERMS) {
  for (const name of [term.label, ...term.aliases]) {
    termsByKind[term.kind].set(normalizeTag(name), term);
  }
  broaderIds(term);
}

export function canonicalTag(raw: string, kind: TermKind): string {
  const name = normalizeTag(raw);
  return termsByKind[kind].get(name)?.label ?? name;
}

/**
 * Whether we know this as a work term. Matching rules must be known terms,
 * because no filter can list every personal detail.
 */
export function isKnownTerm(raw: string, kind: TermKind): boolean {
  return termsByKind[kind].has(normalizeTag(raw));
}

export type Credit = (required: string, held: string, kind: TermKind) => 0 | 0.5 | 1;

export const credit: Credit = (required, held, kind) => {
  const requiredName = canonicalTag(required, kind);
  const heldName = canonicalTag(held, kind);
  if (requiredName === heldName) return 1;
  if (kind === 'credential') return 0;
  const requirement = termsByKind[kind].get(requiredName);
  const holding = termsByKind[kind].get(heldName);
  if (!requirement || !holding) return 0;
  if (ancestors.get(holding.id)?.has(requirement.id)) return 1;
  if (
    ancestors.get(requirement.id)?.has(holding.id) ||
    requirement.related.includes(holding.id) ||
    holding.related.includes(requirement.id)
  )
    return 0.5;
  return 0;
};

export function expandTag(tag: string, kind: TermKind): string[] {
  const name = normalizeTag(tag);
  const root = termsByKind[kind].get(name);
  if (!root) return [name];
  const names = new Set<string>();
  for (const term of TERMS) {
    if (term.id === root.id || ancestors.get(term.id)?.has(root.id)) {
      for (const label of [term.label, ...term.aliases]) names.add(label);
    }
  }
  return [...names].sort();
}

const matchers = new Map<string, { lookup: Map<string, Term>; pattern: RegExp }>();
const wordCharacters = '\\p{L}\\p{N}\\p{M}_';
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

function matcher(kinds: readonly TermKind[]) {
  const selected = kindsInOrder.filter((kind) => kinds.includes(kind));
  const key = selected.join(',');
  const cached = matchers.get(key);
  if (cached) return cached;
  const lookup = new Map<string, Term>();
  for (const kind of selected) {
    for (const [name, term] of termsByKind[kind]) {
      if (!lookup.has(name)) lookup.set(name, term);
    }
  }
  const alternatives = [...lookup.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[^\\S\\f]+'));
  const pattern = new RegExp(
    `(?<![${wordCharacters}])(?:${alternatives.join('|')})(?![${wordCharacters}])`,
    'gu',
  );
  const result = { lookup, pattern };
  matchers.set(key, result);
  return result;
}

function searchableText(text: string) {
  if (/^[\x20-\x7e\n\r\t\f]*$/.test(text)) return { value: text.toLowerCase() };
  const parts: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { segment, index } of segmenter.segment(text)) {
    const part = segment.normalize('NFKC').toLowerCase();
    parts.push(part);
    for (let i = 0; i < part.length; i++) {
      starts.push(index);
      ends.push(index + segment.length);
    }
  }
  return { value: parts.join(''), starts, ends };
}

export function findTerms(
  text: string,
  kinds: readonly TermKind[] = kindsInOrder,
): { term: Term; start: number; end: number }[] {
  if (kinds.length === 0 || text.length === 0) return [];
  const { lookup, pattern } = matcher(kinds);
  const { value, starts, ends } = searchableText(text);
  const result: { term: Term; start: number; end: number }[] = [];
  for (const match of value.matchAll(pattern)) {
    const term = lookup.get(normalizeTag(match[0]));
    const start = starts?.[match.index] ?? match.index;
    const end = ends?.[match.index + match[0].length - 1] ?? match.index + match[0].length;
    // Compatibility characters can expand, for example a ligature into several letters.
    if (
      term &&
      lookup.get(normalizeTag(text.slice(start, end))) === term &&
      (result.at(-1)?.end ?? 0) <= start
    ) {
      result.push({ term, start, end });
    }
  }
  return result;
}
