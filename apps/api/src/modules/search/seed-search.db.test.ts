import { MemoryBlobStore } from '@aptura/ports';
import { seed } from '@aptura/db/seed';
import { beforeAll, describe, expect, it } from 'vitest';
import { materializeLocalDemo } from '../../reset.js';
import { createTestApp } from '../../testing/app.js';
import { insertUser, useTestDatabase } from '../../testing/database.js';
import type { SearchInput } from './query.js';
import { readOptions, runSearch } from './service.js';

/**
 * What ops sees on a new demo database: the seed, then the same demo step as
 * `pnpm db:reset`, which adds the experts' own skills and fields.
 */

const database = useTestDatabase();
let target: ReturnType<typeof createTestApp>;
let opsId: string;

beforeAll(async () => {
  await seed(database.db, { password: 'seed-search-test-password' });
  target = createTestApp(database.db);
  await materializeLocalDemo(database.db, target.deps.env, () => new MemoryBlobStore());
  opsId = (await insertUser(database.db, 'ops')).id;
});

const deps = () => ({ db: database.db, env: target.deps.env, deadline: undefined });
const everyone: SearchInput = {
  skills: { terms: [], match: 'any' },
  domains: { terms: [], match: 'any' },
  score: null,
  projects: { ids: [], match: 'any' },
  includeBlocked: false,
  limit: 50,
};

const search = async (filters: Partial<SearchInput>) => {
  const page = await runSearch(deps(), opsId, { ...everyone, ...filters });
  // A seeded search always finishes, so ops never sees a partial result.
  expect(page).toMatchObject({ nextCursor: null, partial: false });
  return page.rows;
};

const names = (rows: { name: string }[]) => rows.map(({ name }) => name).sort();

describe('pool search on the demo data', () => {
  it('finds the demo experts by skill, field, score and project', async () => {
    expect(await search({})).toHaveLength(12);
    expect(names(await search({ skills: { terms: ['clinical trials'], match: 'any' } }))).toEqual([
      'Amara Okafor',
      'Chiara Romano',
      'Hugo Almeida',
      'Jonas Weber',
    ]);
    const both = await search({
      skills: { terms: ['clinical trials', 'protocol review'], match: 'all' },
    });
    expect(both).toMatchObject([
      {
        name: 'Jonas Weber',
        // Shown in sentence case, as ranking shows them. The filters themselves are unchanged.
        reasons: [{ label: 'Clinical trials' }, { label: 'Protocol review' }],
      },
    ]);
    expect(names(await search({ domains: { terms: ['finance'], match: 'any' } }))).toEqual([
      'Benedikt Larsen',
      'Dev Malhotra',
      'Grace Nakamura',
      'Ines Castillo',
      'Keiko Tanaka',
    ]);
    expect(await search({ score: { assessmentId: null, minimum: 80 } })).toHaveLength(4);

    const { projects } = await readOptions(deps());
    const oncology = projects.find(({ name }) => name === 'Oncology trial protocol review');
    if (oncology === undefined) throw new Error('Missing the seeded project');
    expect(await search({ projects: { ids: [oncology.id], match: 'any' } })).toMatchObject([
      { name: 'Jonas Weber', reasons: [{ detail: 'Working on it now' }] },
    ]);
  });
});
