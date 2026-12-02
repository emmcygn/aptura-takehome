import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Json = Record<string, unknown>;
const ENVIRONMENTS = ['demo-plan', 'demo'] as const;

export interface GitHubState {
  environments: Record<string, unknown>;
  policies: Record<string, unknown>;
  runs: unknown;
}

const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null ? (value as Json) : {};
const array = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);

/** Reads saved GitHub API replies. Anything missing or unexpected blocks the deploy. */
export function githubBlockers(state: GitHubState, sha: string): string[] {
  const blockers: string[] = [];
  for (const name of ENVIRONMENTS) {
    const environment = object(state.environments[name]);
    if (environment['name'] !== name) blockers.push(`${name}: the environment is missing`);
    const reviewed = array(environment['protection_rules']).some(
      (rule) => rule['type'] === 'required_reviewers' && array(rule['reviewers']).length > 0,
    );
    if (!reviewed) blockers.push(`${name}: no required reviewer`);
    if (environment['can_admins_bypass'] !== false) {
      blockers.push(`${name}: admins can bypass it, or GitHub didn't say`);
    }
    const branches = array(object(state.policies[name])['branch_policies']);
    if (
      object(environment['deployment_branch_policy'])['custom_branch_policies'] !== true ||
      branches.length !== 1 ||
      branches[0]?.['name'] !== 'main' ||
      branches[0]['type'] !== 'branch'
    ) {
      blockers.push(`${name}: it must allow only the main branch`);
    }
  }
  // The newest run counts, so a later failure beats an earlier pass.
  const [latest] = array(object(state.runs)['workflow_runs'])
    .filter(
      (run) =>
        run['head_sha'] === sha &&
        run['head_branch'] === 'main' &&
        run['event'] === 'push' &&
        run['path'] === '.github/workflows/ci.yml',
    )
    .sort((a, b) => Number(b['run_number']) - Number(a['run_number']));
  if (latest?.['status'] !== 'completed' || latest['conclusion'] !== 'success') {
    blockers.push('CI has not passed for this exact commit on main');
  }
  return blockers;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir = '', sha = ''] = process.argv.slice(2);
  const read = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const each = (kind: string) =>
    Object.fromEntries(ENVIRONMENTS.map((name) => [name, read(`${kind}-${name}.json`)]));
  const blockers = githubBlockers(
    { environments: each('environment'), policies: each('policies'), runs: read('runs.json') },
    sha,
  );
  for (const blocker of blockers) console.error(`blocked: ${blocker}`);
  if (blockers.length > 0) process.exitCode = 1;
}
