import { projects, users } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { MemoryBlobStore } from '@aptura/ports';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { listMatches } from '../modules/matching/service.js';
import { runSearch } from '../modules/search/service.js';
import { materializeLocalDemo } from '../reset.js';
import { createTestApp } from '../testing/app.js';
import { useTestDatabase } from '../testing/database.js';

/**
 * Past performance in ranking and pool search, on a new demo database: the
 * seed, then the same demo step as `pnpm db:reset`, which adds the quality
 * module's made-up review history.
 */

const database = useTestDatabase();
let target: ReturnType<typeof createTestApp>;
let trialsId: string;
let opsId: string;

async function idOf(email: string) {
  const [row] = await database.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));
  if (row === undefined) throw new Error(`missing ${email}`);
  return row.id;
}

beforeAll(async () => {
  await seed(database.db, { password: 'quality-ranking-test-password' });
  target = createTestApp(database.db);
  await materializeLocalDemo(database.db, target.deps.env, () => new MemoryBlobStore());
  const [trials] = await database.db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.name, 'Oncology trial protocol review'));
  if (trials === undefined) throw new Error('missing trials project');
  trialsId = trials.id;
  opsId = await idOf('olivia.park@aptura.test');
});

describe('ranking and search', () => {
  async function findRow(expertId: string) {
    for (const group of ['ranked', 'needs_checking', 'excluded'] as const) {
      let cursor: string | undefined;
      do {
        const page = await listMatches(target.deps, {
          projectId: trialsId,
          group,
          includePipeline: true,
          limit: 50,
          cursor,
        });
        const row = page.rows.find((r) => r.expertId === expertId);
        if (row !== undefined) return { group, row };
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    }
    throw new Error('not ranked');
  }

  it('shows "Past performance" for the priority expert and excludes do not re-staff', async () => {
    const strong = await findRow(await idOf('liora.venn@example.com'));
    expect(strong.group).not.toBe('excluded');
    expect(strong.row.reasons).toContainEqual(
      expect.objectContaining({
        label: 'Past performance',
        detail: expect.stringMatching(
          /^Strong on Clinical evidence review \(Nov\) \(\d\.\d\/5, 24 tasks\)/,
        ),
        weight: 3,
      }),
    );
    const thin = await findRow(await idOf('niko.arlen@example.com'));
    expect(thin.group).toBe('excluded');
    expect(thin.row.checks).toContainEqual(
      expect.objectContaining({ key: 'past_performance', state: 'fail' }),
    );
  });

  it('leaves a provisional expert unboosted', async () => {
    const late = await findRow(await idOf('hugo.almeida@example.com'));
    expect(late.row.reasons).toContainEqual(
      expect.objectContaining({ label: 'Past performance', weight: 0 }),
    );
  });

  it('filters pool search by tier, with the reason', async () => {
    const page = await runSearch(target.deps, opsId, {
      skills: { terms: [], match: 'any' },
      domains: { terms: [], match: 'any' },
      score: null,
      projects: { ids: [], match: 'any' },
      includeBlocked: false,
      tiers: ['restaff_priority'],
      limit: 50,
    });
    expect(page.rows.map(({ expertId }) => expertId)).toContain(
      await idOf('liora.venn@example.com'),
    );
    expect(page.rows.map(({ expertId }) => expertId)).not.toContain(
      await idOf('niko.arlen@example.com'),
    );
    expect(
      page.rows.every(({ reasons }) => reasons.some(({ filter }) => filter === 'quality')),
    ).toBe(true);
  });
});
