import type { Env } from '@aptura/config';
import { jobs, projects, users, type Db } from '@aptura/db';
import { seed } from '@aptura/db/seed';
import { loadTestEnv } from '@aptura/db/testing';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { planPurge, runPurgeCommand } from './demo-purge.js';
import { addDemoEvergreenJobs, DEMO_EVERGREEN_TITLES } from './modules/jobs/demo.js';
import { addDemoProject, DEMO_PROJECT_NAME } from './modules/projects/demo.js';
import { createTestApp } from './testing/app.js';
import { insertUser, useTestDatabase } from './testing/database.js';

/*
 * Real Postgres. The demo seed adds its evergreen jobs and demo project "now",
 * so a swarm run right after a seed shares their created-at window. demo:purge
 * must list and change only the swarm rows.
 */

const database = useTestDatabase();
let db: Db;
let env: Env;
const from = new Date(Date.now() - 60_000).toISOString();
const to = () => new Date(Date.now() + 60_000).toISOString();
const swarm = { experts: [] as string[], jobs: [] as string[], projects: [] as string[] };
const seeded = { jobs: [] as string[], projects: [] as string[] };

beforeAll(async () => {
  db = database.db;
  env = { ...loadTestEnv(), NODE_ENV: 'test' } as Env;
  createTestApp(db);
  await seed(db, { password: 'local-reset-test-only' });
  await addDemoEvergreenJobs(db);
  await addDemoProject(db);

  const ops = await insertUser(db, 'ops');
  for (const tag of ['s1', 's2']) {
    const expert = await insertUser(db, 'expert');
    await db
      .update(users)
      .set({ email: `swarm+${tag}@example.com` })
      .where(eq(users.id, expert.id));
    swarm.experts.push(expert.id);
  }
  const projectRows = await db
    .insert(projects)
    .values([{ name: 'Swarm project', status: 'active', createdBy: ops.id }])
    .returning({ id: projects.id });
  swarm.projects = projectRows.map(({ id }) => id);
  const jobRows = await db
    .insert(jobs)
    .values(
      ['Swarm job A', 'Swarm job B'].map((title) => ({
        title,
        description: 'Made-up swarm job.',
        status: 'published' as const,
        publishedAt: new Date(),
        createdBy: ops.id,
      })),
    )
    .returning({ id: jobs.id });
  swarm.jobs = jobRows.map(({ id }) => id);

  seeded.jobs = (
    await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(inArray(jobs.title, [...DEMO_EVERGREEN_TITLES, 'DCF model task author']))
  ).map(({ id }) => id);
  seeded.projects = (
    await db
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.name, [DEMO_PROJECT_NAME, 'DCF task batch – December']))
  ).map(({ id }) => id);
});

const run = async (extra: string[]) => {
  const lines: string[] = [];
  const code = await runPurgeCommand(
    ['--email-like', 'swarm+%@example.com', '--created-between', from, to(), ...extra],
    { env, db, print: (line) => lines.push(line) },
  );
  return { code, out: lines.join('\n') };
};

const ids = <T extends { id: string }>(rows: T[]) => rows.map(({ id }) => id).sort();

describe('demo:purge skips seeded rows', () => {
  it('has seeded evergreen jobs and the demo project inside the swarm window', () => {
    expect(seeded.jobs).toHaveLength(DEMO_EVERGREEN_TITLES.length + 1);
    expect(seeded.projects).toHaveLength(2);
  });

  it('plans only the swarm rows and reports the seeded ones as skipped', async () => {
    const plan = await planPurge(db, {
      emailLike: 'swarm+%@example.com',
      from: new Date(from),
      to: new Date(to()),
    });
    expect(ids(plan.experts)).toEqual([...swarm.experts].sort());
    expect(ids(plan.jobs)).toEqual([...swarm.jobs].sort());
    expect(ids(plan.projects)).toEqual([...swarm.projects].sort());
    expect(ids(plan.skipped.jobs)).toEqual([...seeded.jobs].sort());
    expect(ids(plan.skipped.projects)).toEqual([...seeded.projects].sort());

    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/skip seeded job {5}Clinical reviewers \(ongoing\)/);
    expect(out).toMatch(
      /2 experts, 2 jobs, 1 projects; skipped 6 seeded \(0 experts, 4 jobs, 2 projects\)/,
    );
    expect(out).not.toMatch(/close job {6}.*\(ongoing\)/);
  });

  it('never selects a core seed job or project, whatever the window', async () => {
    const plan = await planPurge(db, {
      emailLike: 'swarm+%@example.com',
      from: new Date(0),
      to: new Date(Date.now() + 60_000),
    });
    expect(ids(plan.jobs)).toEqual([...swarm.jobs].sort());
    expect(ids(plan.projects)).toEqual([...swarm.projects].sort());
    expect(ids(plan.experts)).toEqual([...swarm.experts].sort());
  });

  it('with --yes leaves every seeded row as it was', async () => {
    const before = await db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(inArray(jobs.id, seeded.jobs));
    const { code, out } = await run(['--yes']);
    expect(out).toMatch(/done/);
    expect(code).toBe(0);

    const after = await db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(inArray(jobs.id, seeded.jobs));
    expect(after.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      before.sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(after.every(({ status }) => status === 'published')).toBe(true);
    const [demoProject] = await db
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.name, DEMO_PROJECT_NAME));
    expect(demoProject?.status).toBe('draft');

    const swarmJobs = await db
      .select({ status: jobs.status })
      .from(jobs)
      .where(inArray(jobs.id, swarm.jobs));
    expect(swarmJobs.every(({ status }) => status === 'closed')).toBe(true);
    const [swarmProject] = await db
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, swarm.projects[0]!));
    expect(swarmProject?.status).toBe('archived');
  });
});
