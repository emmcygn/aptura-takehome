import { expect, it } from 'vitest';
import { sharedTags, UNKNOWN_SOURCE } from './shared.js';
import type { FactSource, SourcedTag } from './types.js';

/*
 * Ops, ranking and search get a skill or domain only if we can prove the expert
 * added it. Nothing from a CV is shared yet, even if it's marked as confirmed.
 */

const at = '2026-12-01T00:00:00Z';
const fromCv: FactSource = {
  origin: 'cv',
  parseId: '00000000-0000-4000-8000-000000000001',
  checkedAt: null,
  confidence: 0.95,
  strength: 'claimed',
  evidence: [{ start: 7, end: 10, quote: 'SQL', context: 'skills' }],
};
const entered: FactSource = { ...UNKNOWN_SOURCE, origin: 'expert' };
const tag = (value: string, source: FactSource): SourcedTag => ({ value, source });
const names = (tags: readonly { value: string }[]) => tags.map(({ value }) => value);

it.each<[string, 'skills' | 'domains', string, FactSource, boolean]>([
  ['added by the expert', 'skills', 'sql', entered, true],
  ['a domain the expert added', 'domains', 'banking', entered, true],
  // The expert can add these. A CV never can.
  ['could be personal, but added by the expert', 'skills', 'nursing', entered, true],
  ['added, then removed', 'skills', 'sql', { ...entered, removedAt: at }, false],
  ['from a CV, not confirmed', 'skills', 'sql', fromCv, false],
  ['from a CV, with work', 'skills', 'sql', { ...fromCv, strength: 'attributed' }, false],
  ['from a CV, marked as confirmed', 'skills', 'sql', { ...fromCv, checkedAt: at }, false],
  ['from a CV, dismissed', 'skills', 'sql', { ...fromCv, removedAt: at }, false],
  ['from an unknown source', 'skills', 'sql', UNKNOWN_SOURCE, false],
  ['unknown, but marked as checked', 'skills', 'sql', { ...UNKNOWN_SOURCE, checkedAt: at }, false],
  ['a term that was renamed', 'skills', 'financial modeling', entered, false],
  ['a term we don’t know', 'skills', 'zzz qqq', entered, false],
  ['a skill saved as a domain', 'domains', 'sql', entered, false],
])('%s: shared or hidden (%s, "%s")', (_why, field, value, source, isShared) => {
  // Whatever the column says, a hidden term never becomes shared.
  for (const column of [[], [value]]) {
    const shared = names(sharedTags(field, [tag(value, source)], column));
    expect(shared).toEqual(isShared && column.length > 0 ? [value] : []);
  }
});

it('shares nothing from a field if its saved terms and column don’t match', () => {
  const saved = [tag('python', entered), tag('sql', entered), tag('excel', fromCv)];
  expect(names(sharedTags('skills', saved, ['sql', 'python']))).toEqual(['python', 'sql']);
  for (const column of [['sql'], ['sql', 'python', 'excel'], ['sql', 'python', 'java'], []]) {
    expect(sharedTags('skills', saved, column)).toEqual([]);
  }
});

it.each<[string, unknown, string[]]>([
  ['there are none', undefined, ['sql']],
  ['the list is empty', [], []],
  ['they aren’t a list', { value: 'sql' }, ['sql']],
  ['one is broken', [tag('sql', entered), { value: 'python' }], ['sql', 'python']],
  ['a source is broken', [{ value: 'sql', source: { origin: 'expert' } }], ['sql']],
  ['one is repeated', [tag('sql', entered), tag('sql', entered)], ['sql', 'sql']],
])('shares nothing if the saved terms can’t be read: %s', (_why, saved, column) => {
  expect(sharedTags('skills', saved, column)).toEqual([]);
});

it('shares only the term and that the expert added it, not the rest of what’s saved', () => {
  const saved = tag('sql', { ...fromCv, origin: 'expert', checkedAt: at, strength: 'attributed' });
  expect(sharedTags('skills', [saved], ['sql'])).toEqual([tag('sql', entered)]);
});

it('keeps seeded terms of unknown origin hidden after the expert adds one', () => {
  const saved = [tag('clinical trials', UNKNOWN_SOURCE), tag('sql', entered)];
  expect(names(sharedTags('skills', saved, ['clinical trials', 'sql']))).toEqual(['sql']);
});

it('gives the same result whatever hidden terms are saved, and wherever they are', () => {
  const visible = [tag('sql', entered), tag('python', entered)];
  const none = sharedTags('skills', visible, ['sql', 'python']);
  expect(none).toEqual(visible);
  for (const source of [fromCv, { ...fromCv, removedAt: at }, { ...entered, removedAt: at }]) {
    const hidden = ['excel', 'java', 'tableau'].map((value) => tag(value, source));
    const [first, ...rest] = visible;
    if (!first) throw new Error('There should be visible terms');
    for (const saved of [
      [...hidden, ...visible],
      [...visible, ...hidden],
      [first, ...hidden, ...rest],
    ]) {
      expect(sharedTags('skills', saved, ['sql', 'python'])).toEqual(none);
    }
  }
});
