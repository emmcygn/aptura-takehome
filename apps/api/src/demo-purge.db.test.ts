import { jobs, projects, users, type Db } from '@aptura/db';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './testing/app.js';
import { insertUser, useTestDatabase } from './testing/database.js';
import { loadTestEnv } from '@aptura/db/testing';
import type { Env } from '@aptura/config';
import { parseArgs, runPurgeCommand } from './demo-purge.js';

/* Real Postgres. C69: clean up swarm test records without demo:reset. */

const database = useTestDatabase();
let db: Db;
let env: Env;
const from = new Date(Date.now() - 60_000).toISOString();
const to = () => new Date(Date.now() + 60_000).toISOString();
const ids: { experts: string[]; keep: string; job: string; draftJob: string; project: string } = {
  experts: [],
  keep: '',
  job: '',
  draftJob: '',
  project: '',
};

beforeAll(async () => {
  db = database.db;
  env = { ...loadTestEnv(), NODE_ENV: 'test' } as Env;
  createTestApp(db);
  const ops = await insertUser(db, 'ops');
  for (const tag of ['a1', 'b2']) {
    const expert = await insertUser(db, 'expert');
    await db
      .update(users)
      .set({ email: `swarm+${tag}@example.com` })
      .where(eq(users.id, expert.id));
    ids.experts.push(expert.id);
  }
  ids.keep = (await insertUser(db, 'expert')).id;
  const [project] = await db
    .insert(projects)
    .values({ name: 'Swarm T2 project', status: 'active', createdBy: ops.id })
    .returning({ id: projects.id });
  ids.project = project!.id;
  const job = (status: 'draft' | 'published', title: string) => ({
    title,
    description: 'Made-up swarm job.',
    status,
    publishedAt: status === 'published' ? new Date() : null,
    createdBy: ops.id,
  });
  const rows = await db
    .insert(jobs)
    .values([job('published', 'Swarm T2 job'), job('draft', 'Swarm draft')])
    .returning({ id: jobs.id });
  ids.job = rows[0]!.id;
  ids.draftJob = rows[1]!.id;
});

const run = async (extra: string[], runEnv: Env = env) => {
  const lines: string[] = [];
  const code = await runPurgeCommand(
    ['--email-like', 'swarm+%@example.com', '--created-between', from, to(), ...extra],
    { env: runEnv, db, print: (line) => lines.push(line) },
  );
  return { code, out: lines.join('\n') };
};

describe('demo:purge', () => {
  it('refuses a pattern that could match real addresses, and a bad window', () => {
    expect(() => parseArgs(['--email-like', '%', '--created-between', from, to()])).toThrow();
    expect(() => parseArgs(['--email-like', 'swarm+%', '--created-between', to(), from])).toThrow();
  });

  it('refuses production outside the approved demo', async () => {
    const { code, out } = await run(['--yes'], { ...env, NODE_ENV: 'production' } as Env);
    expect(code).toBe(3);
    expect(out).toMatch(/refuses/);
  });

  it('prints a dry run by default and changes nothing', async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/DRY RUN/);
    expect(out).toMatch(/erase expert {3}swarm\+a1@example\.com/);
    expect(out).toMatch(/close job {6}Swarm T2 job/);
    expect(out).toMatch(/keep job {7}Swarm draft/);
    expect(out).toMatch(/archive project Swarm T2 project/);
    expect(out).not.toMatch(new RegExp(ids.keep));
    const experts = await db
      .select({ anonymizedAt: users.anonymizedAt })
      .from(users)
      .where(inArray(users.id, ids.experts));
    expect(experts.every((e) => e.anonymizedAt === null)).toBe(true);
  });

  it('with --yes erases the experts, closes the job and archives the project; a rerun is a no-op', async () => {
    const { code, out } = await run(['--yes']);
    expect(out).toMatch(/done/);
    expect(code).toBe(0);
    const experts = await db
      .select({ email: users.email, anonymizedAt: users.anonymizedAt })
      .from(users)
      .where(inArray(users.id, [...ids.experts, ids.keep]));
    const erased = experts.filter((e) => e.anonymizedAt !== null);
    expect(erased).toHaveLength(2);
    expect(erased.some((e) => e.email.startsWith('swarm+'))).toBe(false);
    const [job] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, ids.job));
    expect(job?.status).toBe('closed');
    const [project] = await db
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, ids.project));
    expect(project?.status).toBe('archived');

    const again = await run(['--yes']);
    expect(again.code).toBe(0);
    expect(again.out).not.toMatch(/erase expert|close job|archive project/);
  });
});
