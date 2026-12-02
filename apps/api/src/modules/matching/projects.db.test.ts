import { newId, projects, PROJECT_STATUSES, type Db, type ProjectStatus } from '@aptura/db';
import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestApp, insertAccount, TestBrowser } from '../../testing/app.js';
import { useTestDatabase } from '../../testing/database.js';
import { listProjects } from './projects.js';

/** The list of projects ops use to reach a ranking. */

const database = useTestDatabase();
let db: Db;
let ops: { id: string; email: string };
let target: ReturnType<typeof createTestApp>;

beforeAll(async () => {
  db = database.db;
  target = createTestApp(db);
  ops = await insertAccount(db, 'ops');
});

beforeEach(async () => {
  // Nothing from an earlier test is listed.
  await db.update(projects).set({ status: 'archived' });
});

async function addProjects(count: number, status: ProjectStatus = 'active', year = 2030) {
  const rows = Array.from({ length: count }, (_, n) => ({
    id: newId(),
    name: `Project ${n}`,
    status,
    requiredSkills: ['valuation'],
    createdBy: ops.id,
    createdAt: new Date(Date.UTC(year, 0, 1, 0, n)),
  }));
  await db.insert(projects).values(rows);
  return rows.reverse().map(({ id }) => id);
}
const listed = async () => (await listProjects({ db })).projects.map(({ id }) => id);

it.each([
  [0, false],
  [49, false],
  [50, false],
  [51, true],
])(
  'with %s projects, lists the newest 50 at most, and says if there are more: %s',
  async (count, more) => {
    const newest = count === 0 ? [] : await addProjects(count);
    const result = await listProjects({ db });
    expect(result.projects.map(({ id }) => id)).toEqual(newest.slice(0, 50));
    expect(result.more).toBe(more);
  },
);

it('only reads 51 projects from the database, however many there are', async () => {
  const queries: { sql: string; params: unknown[] }[] = [];
  await db.transaction(async (tx) => {
    const session = tx._.session;
    const prepare = session.prepareQuery.bind(session);
    const spy = vi.spyOn(session, 'prepareQuery').mockImplementation((...args) => {
      const query = prepare(...args);
      queries.push(query.getQuery());
      return query;
    });
    try {
      await listProjects({ db: tx as unknown as Db });
    } finally {
      spy.mockRestore();
    }
  });
  expect(queries).toHaveLength(1);
  expect(queries[0]?.sql).toMatch(/ limit \$\d+$/);
  expect(queries[0]?.params.at(-1)).toBe(51);
});

it('orders by when each was created, not its ID, then by ID if they’re the same', async () => {
  const newer = await addProjects(2, 'active', 2031);
  // These have later IDs, but were created earlier.
  const older = await addProjects(2, 'draft', 2029);
  expect(await listed()).toEqual([...newer, ...older]);

  const same = [newId(), newId(), newId()];
  for (const id of same) {
    await db.insert(projects).values({
      id,
      name: 'Same time',
      status: 'active',
      createdBy: ops.id,
      createdAt: new Date('2032-01-01T00:00:00Z'),
    });
  }
  expect((await listed()).slice(0, 3)).toEqual(same.sort().reverse());
});

it.each(PROJECT_STATUSES)('lists a project only while it’s draft or active: %s', async (status) => {
  const [id] = await addProjects(1, status);
  const isOpen = status === 'draft' || status === 'active';
  expect(await listed()).toEqual(isOpen ? [id] : []);
  if (!isOpen || id === undefined) return;
  // Every project that's listed can be ranked.
  await expect(target.deps.seams.matching.rank({ projectId: id, limit: 5 })).resolves.toEqual([]);
  await db.update(projects).set({ status: 'completed' }).where(eq(projects.id, id));
  expect(await listed()).toEqual([]);
});

it('is for signed-in ops only', async () => {
  await addProjects(1);
  const expert = await insertAccount(db, 'expert');
  const visitor = new TestBrowser(target);
  const signedOut = await visitor.query('ops', 'matching.listProjects');
  expect(signedOut.error?.data.reason).toBe('signed_out');
  expect(signedOut.raw).not.toContain('Project 0');
  await visitor.signIn('expert', expert.email);
  const refused = await visitor.query('expert', 'matching.listProjects');
  expect(refused.error?.data.reason).toBe('wrong_role');
  expect(refused.raw).not.toContain('Project 0');

  const allowed = new TestBrowser(target);
  await allowed.signIn('ops', ops.email);
  expect((await allowed.query('ops', 'matching.listProjects')).status).toBe(200);
});
