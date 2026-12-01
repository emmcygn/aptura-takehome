import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  canonicalTag,
  credit,
  expandTag,
  findTerms,
  normalizeTag,
  TAXONOMY_VERSION,
  TERMS,
} from './index.js';

describe('taxonomy', () => {
  it('has a reviewed label for every seeded skill and domain', () => {
    const seed = readFileSync(
      new URL('../../../../../packages/db/src/seed.ts', import.meta.url),
      'utf8',
    );
    expect(TAXONOMY_VERSION).toBe('taxonomy-v1');
    expect(TERMS.length).toBeGreaterThanOrEqual(110);
    expect(TERMS.length).toBeLessThanOrEqual(130);
    expect(new Set(TERMS.map(({ id }) => id)).size).toBe(TERMS.length);
    // Experts, jobs and projects. A project's tags are its default matching rules.
    const fields = [
      ...seed.matchAll(/\b(skills|domains|requiredSkills|requiredDomains): \[([^\]\n]*)\]/g),
    ];
    expect(fields.filter(([, field]) => field?.startsWith('required'))).toHaveLength(6);
    for (const [, field = '', list = ''] of fields) {
      const kind = /skills$/i.test(field) ? 'skill' : 'domain';
      for (const [, label = ''] of list.matchAll(/'([^']+)'/g)) {
        const known = TERMS.some((term) => term.kind === kind && term.label === label);
        expect(known, `${kind}: ${label}`).toBe(true);
      }
    }
  });

  it('has unique names and same-kind, acyclic links', () => {
    const byId = new Map(TERMS.map((term) => [term.id, term]));
    const names = new Set<string>();
    for (const term of TERMS) {
      expect(term.label).toBe(normalizeTag(term.label));
      for (const name of [term.label, ...term.aliases]) {
        const key = `${term.kind}:${normalizeTag(name)}`;
        expect(names.has(key), key).toBe(false);
        names.add(key);
      }
      for (const id of [...term.broader, ...term.related]) {
        expect(byId.get(id)?.kind).toBe(term.kind);
        expect(id).not.toBe(term.id);
      }
      function visit(id: string, path: readonly string[]) {
        expect(path).not.toContain(id);
        for (const parent of byId.get(id)?.broader ?? []) visit(parent, [...path, id]);
      }
      visit(term.id, []);
    }
  });

  it('normalizes, expands descendants and gives directional credit', () => {
    expect(normalizeTag('  ＰＹＴＨＯＮ\t  Models ')).toBe('python models');
    expect(canonicalTag('Financial Modeling', 'skill')).toBe('financial modelling');
    expect(canonicalTag(' A bespoke  technique ', 'skill')).toBe('a bespoke technique');
    expect(credit('healthcare', 'oncology', 'domain')).toBe(1);
    expect(credit('healthcare', 'immuno-oncology', 'domain')).toBe(1);
    expect(credit('oncology', 'healthcare', 'domain')).toBe(0.5);
    expect(credit('clinical trials', 'protocol review', 'skill')).toBe(0.5);
    expect(credit('clinical trials', 'contract review', 'skill')).toBe(0);
    expect(credit('CFA', 'Chartered Financial Analyst', 'credential')).toBe(1);
    expect(credit('CFA', 'CPA', 'credential')).toBe(0);
    expect(credit('bespoke', ' BESPOKE ', 'skill')).toBe(1);
    expect(credit('bespoke', 'python', 'skill')).toBe(0);
    const expanded = expandTag('health care', 'domain');
    expect(expanded).toEqual([...new Set(expanded)].sort());
    expect(expanded).toEqual(
      expect.arrayContaining(['healthcare', 'health care', 'oncology', 'immuno-oncology']),
    );
    expect(expandTag(' Bespoke   Tools ', 'skill')).toEqual(['bespoke tools']);
  });

  it('finds longest non-overlapping matches with exact offsets and word boundaries', () => {
    const text =
      'éJava JavaScript /  Ｆinancial\tmodeling; Microsoft Excel and clinical trial management.';
    const matches = findTerms(text, ['skill']);
    expect(matches.map(({ term, start, end }) => [term.label, text.slice(start, end)])).toEqual([
      ['javascript', 'JavaScript'],
      ['financial modelling', 'Ｆinancial\tmodeling'],
      ['excel', 'Microsoft Excel'],
      ['clinical trial management', 'clinical trial management'],
    ]);
    expect(findTerms('clinical\ftrials', ['skill'])).toEqual([]);
  });
});
