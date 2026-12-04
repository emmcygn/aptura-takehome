import { loadEnv, type Env } from '@aptura/config';
import { createDb, jobs, projects, users, type Db } from '@aptura/db';
import { SEED_EMAILS, SEED_RECORDS } from '@aptura/db/seed';
import { and, asc, eq, gte, isNull, lte, sql, type Column } from 'drizzle-orm';
import { pathToFileURL } from 'node:url';
import { createErasure } from './core/erasure-hooks.js';
import { erasureHooks, validateModuleHooks } from './core/module-hooks.js';
import { assertResetAllowed } from './demo-reset.js';
import { ResetRefused } from './core/demo-reset/reset.js';
import { DEMO_EVERGREEN_TITLES } from './modules/jobs/demo.js';
import { closeJob } from './modules/jobs/service.js';
import { DEMO_PROJECT_NAME } from './modules/projects/demo.js';
import { setProjectStatus } from './modules/projects/service.js';
import { DEMO_QUALITY_PROJECT } from './modules/quality/demo.js';

/*
 * `pnpm demo:purge`: removes made-up test records (swarm runs) that demo:reset
 * cannot target one by one. Experts go through the erasure transaction every
 * module hooks into; jobs are closed and projects archived through their
 * services, as ops would. Nothing is hard-deleted. Prints a dry run unless
 * --yes is given. Local databases and the approved AWS demo only, like
 * demo:reset.
 *
 * Seeded rows are never touched, even inside the window: the demo seed adds
 * its evergreen jobs and demo project at seed time, so they can share a
 * window with a swarm run. They carry no marker column, so they are known by
 * the exact names the seed modules export (the same names the seeds use to
 * stay repeat-safe), and seeded accounts by SEED_EMAILS.
 */

/** Exact job titles, project names and emails written by the core seed and the demo seed hooks. */
export const SEEDED = {
  jobTitles: new Set<string>([...SEED_RECORDS.jobs, ...DEMO_EVERGREEN_TITLES]),
  projectNames: new Set<string>([
    ...SEED_RECORDS.projects,
    DEMO_PROJECT_NAME,
    DEMO_QUALITY_PROJECT,
  ]),
  emails: new Set<string>([...SEED_EMAILS.ops, ...SEED_EMAILS.experts].map((e) => e.toLowerCase())),
};

export const USAGE = `Usage:
  pnpm demo:purge --email-like <pattern> --created-between <from> <to> [--as <ops email>] [--yes]

  --email-like       SQL LIKE pattern for expert emails, e.g. 'swarm+%@example.com'.
                     It must contain '+' or name example.com/example.test, so it can't
                     match a real address by accident.
  --created-between  ISO timestamps. Experts, jobs and projects created in this window
                     are listed. Jobs are closed and projects archived; experts erased.
                     Seeded rows (core seed and demo seed hooks) are always skipped.
  --as               The ops user recorded as the actor (default: the first active ops user).
Without --yes it only prints the plan.`;

export class UsageError extends Error {}

export interface PurgeRequest {
  emailLike: string;
  from: Date;
  to: Date;
  as?: string;
}

export function parseArgs(argv: readonly string[]): { request: PurgeRequest; apply: boolean } {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  let emailLike: string | undefined;
  let from: string | undefined;
  let to: string | undefined;
  let as: string | undefined;
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--yes') apply = true;
    else if (arg === '--help') throw new UsageError('');
    else if (arg === '--email-like') emailLike = args[++i];
    else if (arg === '--as') as = args[++i];
    else if (arg === '--created-between') {
      from = args[++i];
      to = args[++i];
    } else throw new UsageError(`Unexpected argument: ${arg}`);
  }
  if (emailLike === undefined || emailLike.startsWith('--')) {
    throw new UsageError('--email-like needs a pattern');
  }
  if (!/\+|@example\.(com|test)$/.test(emailLike) || emailLike.replaceAll('%', '') === '') {
    throw new UsageError('--email-like must contain + or end in @example.com / @example.test');
  }
  const window = [from, to].map((value) => (value === undefined ? NaN : Date.parse(value)));
  if (window.some(Number.isNaN)) {
    throw new UsageError('--created-between needs two ISO timestamps');
  }
  const [start, end] = window as [number, number];
  if (end <= start) throw new UsageError('--created-between: <to> must be after <from>');
  if (end - start > 24 * 60 * 60 * 1000) {
    throw new UsageError('--created-between: the window can be at most 24 hours');
  }
  return {
    request: { emailLike, from: new Date(start), to: new Date(end), ...(as ? { as } : {}) },
    apply,
  };
}

type ExpertRow = { id: string; email: string; createdAt: Date };
type JobRow = { id: string; title: string; status: string; createdAt: Date };
type ProjectRow = { id: string; name: string; status: string; createdAt: Date };

export interface PurgePlan {
  experts: ExpertRow[];
  jobs: JobRow[];
  projects: ProjectRow[];
  /** Seeded rows in the window. Listed so ops can see them, never changed. */
  skipped: { experts: ExpertRow[]; jobs: JobRow[]; projects: ProjectRow[] };
}

function split<T>(rows: T[], seeded: (row: T) => boolean): [T[], T[]] {
  return [rows.filter((row) => !seeded(row)), rows.filter(seeded)];
}

export async function planPurge(db: Db, request: PurgeRequest): Promise<PurgePlan> {
  const window = (column: Column) => and(gte(column, request.from), lte(column, request.to));
  const experts = await db
    .select({ id: users.id, email: users.email, createdAt: users.createdAt })
    .from(users)
    .where(
      and(
        eq(users.role, 'expert'),
        sql`${users.email} LIKE ${request.emailLike}`,
        window(users.createdAt),
        isNull(users.anonymizedAt),
      ),
    )
    .orderBy(asc(users.createdAt));
  const jobRows = await db
    .select({ id: jobs.id, title: jobs.title, status: jobs.status, createdAt: jobs.createdAt })
    .from(jobs)
    .where(and(window(jobs.createdAt), sql`${jobs.status} <> 'closed'`))
    .orderBy(asc(jobs.createdAt));
  const projectRows = await db
    .select({
      id: projects.id,
      name: projects.name,
      status: projects.status,
      createdAt: projects.createdAt,
    })
    .from(projects)
    .where(and(window(projects.createdAt), sql`${projects.status} <> 'archived'`))
    .orderBy(asc(projects.createdAt));
  const [purgeExperts, seededExperts] = split(experts, (e) =>
    SEEDED.emails.has(e.email.toLowerCase()),
  );
  const [purgeJobs, seededJobs] = split(jobRows, (j) => SEEDED.jobTitles.has(j.title));
  const [purgeProjects, seededProjects] = split(projectRows, (p) =>
    SEEDED.projectNames.has(p.name),
  );
  return {
    experts: purgeExperts,
    jobs: purgeJobs,
    projects: purgeProjects,
    skipped: { experts: seededExperts, jobs: seededJobs, projects: seededProjects },
  };
}

/** The steps that take a project to archived through `setProjectStatus`. */
const TO_ARCHIVED: Record<string, readonly ('completed' | 'archived')[]> = {
  draft: ['archived'],
  active: ['completed', 'archived'],
  paused: ['completed', 'archived'],
  completed: ['archived'],
};

export async function runPurgeCommand(
  argv: readonly string[],
  options: { env?: Env; db?: Db; print?: (line: string) => void } = {},
): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    if (error.message !== '') print(error.message);
    print(USAGE);
    return error.message === '' ? 0 : 2;
  }
  let db = options.db;
  try {
    const env = options.env ?? loadEnv();
    try {
      assertResetAllowed(env);
    } catch (error) {
      if (error instanceof ResetRefused) {
        print('demo:purge refuses to run outside a local database or the approved AWS demo.');
        return 3;
      }
      throw error;
    }
    db ??= createDb(env.DATABASE_URL, { max: 1 });
    const { request, apply } = parsed;
    const plan = await planPurge(db, request);
    print(
      apply
        ? 'demo:purge: applying this plan:'
        : 'demo:purge: DRY RUN. Nothing was saved. Add --yes to apply this plan:',
    );
    for (const e of plan.experts) print(`  erase expert   ${e.email}  ${e.id}`);
    for (const j of plan.jobs) {
      print(
        j.status === 'published'
          ? `  close job      ${j.title}  ${j.id}`
          : `  keep job       ${j.title}  ${j.id} (${j.status}: only a published job can be closed; drafts are not shown to experts)`,
      );
    }
    for (const p of plan.projects) print(`  archive project ${p.name}  ${p.id} (${p.status})`);
    if (plan.experts.length + plan.jobs.length + plan.projects.length === 0) print('  nothing');
    const { skipped } = plan;
    for (const e of skipped.experts) print(`  skip seeded expert  ${e.email}  ${e.id}`);
    for (const j of skipped.jobs) print(`  skip seeded job     ${j.title}  ${j.id}`);
    for (const p of skipped.projects) print(`  skip seeded project ${p.name}  ${p.id}`);
    print(
      `demo:purge: ${plan.experts.length} experts, ${plan.jobs.length} jobs, ${plan.projects.length} projects; ` +
        `skipped ${skipped.experts.length + skipped.jobs.length + skipped.projects.length} seeded ` +
        `(${skipped.experts.length} experts, ${skipped.jobs.length} jobs, ${skipped.projects.length} projects).`,
    );
    if (!apply) return 0;

    const [actor] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(
        and(
          eq(users.role, 'ops'),
          eq(users.status, 'active'),
          isNull(users.anonymizedAt),
          ...(request.as === undefined ? [] : [eq(users.email, request.as)]),
        ),
      )
      .orderBy(asc(users.createdAt))
      .limit(1);
    if (actor === undefined) {
      print('demo:purge: no active ops user to act as. Nothing was saved.');
      return 1;
    }
    const ctx = { db, env };
    validateModuleHooks();
    const erase = createErasure(erasureHooks);
    for (const e of plan.experts) {
      await erase(db, e.id, { actorUserId: actor.id });
      print(`  erased ${e.email}`);
    }
    for (const j of plan.jobs) {
      if (j.status !== 'published') continue;
      await closeJob(ctx, actor.id, j.id);
      print(`  closed ${j.title}`);
    }
    for (const p of plan.projects) {
      for (const status of TO_ARCHIVED[p.status] ?? []) {
        await setProjectStatus(ctx, actor.id, { projectId: p.id, status });
      }
      print(`  archived ${p.name}`);
    }
    print(`demo:purge: done, as ${actor.email}.`);
    return 0;
  } catch {
    print('demo:purge: failed part way. Rerun to finish: each step is repeat-safe.');
    return 1;
  } finally {
    if (options.db === undefined) await db?.$client.end({ timeout: 5 });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runPurgeCommand(process.argv.slice(2));
}
