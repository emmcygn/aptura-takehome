import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything that must be independently reviewed before the demo can deploy.
 * `infra/demo/release-gates.json` holds the full commit hash each review covered,
 * or null. This file only uses Node's own modules, so CI can run it without an install.
 */
export const GATES = [
  'securityReview',
  'costReview',
  'demoMode',
  'originTls',
  'reviewerAccess',
  'database',
  'seeding',
  'email',
  'awsPermissions',
  'serverRelease',
] as const;

export function releaseBlockers(root: string): string[] {
  const value: unknown = JSON.parse(
    readFileSync(join(root, 'infra/demo/release-gates.json'), 'utf8'),
  );
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return ['release-gates.json is not an object'];
  }
  const gates = value as Record<string, unknown>;
  const blockers: string[] = [];
  for (const name of Object.keys(gates)) {
    if (!(GATES as readonly string[]).includes(name)) blockers.push(`${name}: unknown gate`);
  }
  for (const name of GATES) {
    const commit = Object.hasOwn(gates, name) ? gates[name] : undefined;
    if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
      blockers.push(`${name}: no reviewed commit`);
    }
  }
  // A review commit alone can't open these two. The code has to be there as well.
  if (
    !readFileSync(join(root, 'packages/config/src/env.ts'), 'utf8').includes('DEMO_DEPLOYMENT_ID')
  ) {
    blockers.push('demoMode: DEMO_DEPLOYMENT_ID is not in the app settings');
  }
  const migrations = join(root, 'packages/db/migrations');
  const created = readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .some((name) =>
      /CREATE TABLE\s+(?:"?public"?\.)?"?application_decision_requests"?/i.test(
        readFileSync(join(migrations, name), 'utf8'),
      ),
    );
  if (!created) blockers.push('database: application_decision_requests has no migration');
  return blockers;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const blockers = releaseBlockers(fileURLToPath(new URL('../../../', import.meta.url)));
  for (const blocker of blockers) console.error(`blocked: ${blocker}`);
  if (blockers.length > 0) process.exitCode = 1;
}
