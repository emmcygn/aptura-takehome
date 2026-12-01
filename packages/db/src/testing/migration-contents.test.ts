import { expect, it } from 'vitest';
import { assertContentsPreserved, type TableContents } from './migration-contents.js';

const before: TableContents = new Map([
  [
    'offers',
    {
      columns: ['id', 'message', 'updated_at'],
      rows: new Map([
        ['["1"]', { id: '1', message: 'Original', updated_at: '2026-01-01 12:00:00.123456+00' }],
      ]),
    },
  ],
]);

it('reports the changed field when only the offer message changes', () => {
  const after = structuredClone(before);
  after.get('offers')?.rows.set('["1"]', {
    id: '1',
    message: null,
    updated_at: '2026-01-01 12:00:00.123456+00',
  });

  expect(() => assertContentsPreserved(before, after)).toThrow(
    new Error('offers row ["1"] field message changed'),
  );
});

it('reports the key of a missing row', () => {
  const after = structuredClone(before);
  after.get('offers')?.rows.delete('["1"]');

  expect(() => assertContentsPreserved(before, after)).toThrow(
    new Error('offers row ["1"] is missing'),
  );
});

it('reports the key of an extra row', () => {
  const after = structuredClone(before);
  after.get('offers')?.rows.set('["2"]', {
    id: '2',
    message: null,
    updated_at: '2026-01-01 12:00:00.123456+00',
  });

  expect(() => assertContentsPreserved(before, after)).toThrow(
    new Error('offers row ["2"] is extra'),
  );
});
