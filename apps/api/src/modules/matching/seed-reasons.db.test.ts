import { projects, users } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { MemoryBlobStore } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { materializeLocalDemo } from '../../reset.js';
import type { MatchGroupName, MatchRow } from '../../talent/match/views.js';
import { createTestApp } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { listMatches } from './service.js';

/**
 * Ranking reasons on a new demo database: the seed, then the same demo step as
 * `pnpm db:reset`, which adds the experts' own skills and fields.
 */

const database = useTestDatabase();
let target: ReturnType<typeof createTestApp>;

beforeAll(async () => {
  await seed(database.db, { password: 'seed-reasons-test-password' });
  target = createTestApp(database.db);
  await materializeLocalDemo(database.db, target.deps.env, () => new MemoryBlobStore());
});

async function rowFor(projectName: string, email: string): Promise<MatchRow> {
  const { db } = database;
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, projectName));
  const [expert] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (project === undefined || expert === undefined) throw new Error('Missing seed rows');
  for (const group of ['ranked', 'needs_checking', 'excluded'] as MatchGroupName[]) {
    let cursor: string | undefined;
    do {
      const page = await listMatches(target.deps, {
        projectId: project.id,
        group,
        includePipeline: true,
        limit: 50,
        cursor,
      });
      const row = page.rows.find(({ expertId }) => expertId === expert.id);
      if (row !== undefined) return row;
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }
  throw new Error(`${email} is not in any group`);
}

it('says a term is an exact match, rather than repeating its name', async () => {
  const jonas = await rowFor('Oncology trial protocol review', 'jonas.weber@example.com');
  expect(jonas.reasons).toContainEqual(
    expect.objectContaining({
      label: 'Clinical trials',
      detail: 'Exact match. Added by the expert, not checked by Aptura',
    }),
  );
  // Other matches still say what the expert has.
  const elena = await rowFor('Oncology trial protocol review', 'elena.petrova@example.com');
  expect(elena.reasons).toContainEqual(
    expect.objectContaining({
      label: 'Oncology',
      detail: 'Healthcare is related. Added by the expert, not checked by Aptura',
    }),
  );
});

it('names the assessment behind each past score', async () => {
  const elena = await rowFor('Oncology trial protocol review', 'elena.petrova@example.com');
  const scored = elena.reasons.filter(({ detail }) => detail === '80 out of 100 (passed)');
  expect(scored.map(({ label }) => label).sort()).toEqual([
    'Assessment: Clinical research fundamentals',
    'Assessment: Expert screening interview',
  ]);
  for (const { weight } of scored) expect(weight).toBeGreaterThan(0);

  // Each missing result says which assessment it is, so they no longer look the same.
  const chiara = await rowFor('Oncology trial protocol review', 'chiara.romano@example.com');
  const missing = chiara.reasons.filter(({ detail }) => detail === 'No result recorded');
  expect(missing).toHaveLength(3);
  expect(new Set(missing.map(({ label }) => label)).size).toBe(3);
  for (const { label, weight } of missing) {
    expect(label).toMatch(/^Past scores: \S/);
    expect(weight).toBe(0);
  }
});

it('says plainly where and how earlier work on a project ended', async () => {
  const row = await rowFor('Financial model evaluation', 'ines.castillo@example.com');
  const earlier = row.reasons.filter(({ detail }) => detail.startsWith('This project.'));
  expect(earlier).toEqual([
    {
      label: 'Past projects',
      detail: 'This project. Worked until the project ended',
      weight: expect.any(Number),
    },
  ]);
  expect(earlier[0]?.weight).toBeGreaterThan(0);
});
