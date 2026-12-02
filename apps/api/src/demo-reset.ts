import { isApprovedDemo, loadEnv, type Env } from '@aptura/config';
import { createDb, type Db } from '@aptura/db';
import { pathToFileURL } from 'node:url';
import { demoAllowed } from './core/demo.js';
import { resetDemo, ResetRefused, type ResetRequest } from './core/demo-reset/reset.js';
import { isStage, STAGES } from './core/demo-reset/stages.js';
import { findDatabaseError } from './core/errors/describe-error.js';

/*
 * `pnpm demo:reset`: moves demo applications back a stage without wiping the
 * database. It prints a plan and saves nothing unless --yes is given. Local
 * databases and the approved AWS demo only (`live.sh reset`).
 */

export const USAGE = `Usage:
  pnpm demo:reset --email <expert email> [--job <job ID or exact title>] [--back <n>] [--yes]
  pnpm demo:reset --email <expert email> [--job <job ID or exact title>] --to <stage> [--yes]
  pnpm demo:reset --all-demo [--include-new] [--yes]

Stages, earliest first: ${STAGES.join(', ')}.
  --back 1 (the default) moves one stage back. --to start removes the application,
  and the CV and details too when the expert has no other application.
  --all-demo puts every seeded journey back to its seeded stage. New experts,
  applications and jobs stay unless you add --include-new.
Without --yes it only prints the plan.`;

export class UsageError extends Error {}

export function parseArgs(argv: readonly string[]): { request: ResetRequest; apply: boolean } {
  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('--')) throw new UsageError(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (['yes', 'all-demo', 'include-new', 'help'].includes(name)) {
      flags.set(name, true);
      continue;
    }
    if (!['email', 'job', 'back', 'to'].includes(name))
      throw new UsageError(`Unknown option: ${arg}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
    flags.set(name, value);
    i += 1;
  }
  if (flags.has('help')) throw new UsageError('');
  const apply = flags.get('yes') === true;
  const text = (name: string) => {
    const value = flags.get(name);
    return typeof value === 'string' ? value : undefined;
  };
  if (flags.get('all-demo') === true) {
    if (['email', 'job', 'back', 'to'].some((name) => flags.has(name))) {
      throw new UsageError('--all-demo cannot be used with --email, --job, --back or --to');
    }
    return { request: { kind: 'all-demo', includeNew: flags.get('include-new') === true }, apply };
  }
  if (flags.has('include-new')) throw new UsageError('--include-new only goes with --all-demo');
  const email = text('email');
  if (email === undefined) throw new UsageError('Give --email or --all-demo');
  const back = text('back');
  const to = text('to');
  if (back !== undefined && to !== undefined) throw new UsageError('Give --back or --to, not both');
  if (to !== undefined && !isStage(to)) throw new UsageError(`Unknown stage: ${to}`);
  if (back !== undefined && !/^[1-9][0-9]?$/.test(back)) {
    throw new UsageError('--back needs a whole number from 1 to 99');
  }
  const job = text('job');
  return {
    request: {
      kind: 'one',
      email,
      ...(job === undefined ? {} : { job }),
      ...(to !== undefined && isStage(to)
        ? { to }
        : { back: back === undefined ? 1 : Number(back) }),
    },
    apply,
  };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * The same refusal the seed and local reset use (`demoAllowed`), plus: outside
 * the approved AWS demo, the database must be on this machine.
 */
export function assertResetAllowed(env: Env): void {
  if (!demoAllowed(env)) throw new ResetRefused('demo:reset refuses to run in production.');
  if (isApprovedDemo(env)) return;
  const host = URL.parse(env.DATABASE_URL)?.hostname ?? '';
  if (!LOCAL_HOSTS.has(host)) {
    throw new ResetRefused('demo:reset only runs on a local database or the approved AWS demo.');
  }
}

export async function runResetCommand(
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
    assertResetAllowed(env);
    db ??= createDb(env.DATABASE_URL, { max: 1 });
    const result = await resetDemo(db, parsed.request, { apply: parsed.apply });
    print(
      result.applied
        ? 'demo:reset: applied in one transaction.'
        : 'demo:reset: DRY RUN. Nothing was saved. Add --yes to apply this plan:',
    );
    for (const line of result.lines) print(line);
    if (result.notes.length > 0) {
      print('Notes:');
      for (const note of result.notes) print(`  - ${note}`);
    }
    return 0;
  } catch (error) {
    if (error instanceof ResetRefused) {
      print(`demo:reset: ${error.message}`);
      return 3;
    }
    const found = findDatabaseError(error);
    print(
      found === undefined
        ? 'demo:reset: failed. Nothing was saved.'
        : `demo:reset: the database refused (${found.sqlState}${found.constraint ? `, ${found.constraint}` : ''}). Nothing was saved.`,
    );
    return 1;
  } finally {
    if (options.db === undefined) await db?.$client.end({ timeout: 5 });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runResetCommand(process.argv.slice(2));
}
