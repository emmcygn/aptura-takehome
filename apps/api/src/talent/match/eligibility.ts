import type { ExpertFacts, ProjectFacts } from './facts.js';
import { checkNumber } from './numeric.js';

export type MatchGroup = 'ranked' | 'needs_checking' | 'excluded';
export type CheckKey = 'account' | 'pool' | 'already_assigned' | 'hours';
export type CheckDetail =
  | 'ok'
  | 'account_inactive'
  | 'pool_inactive'
  | 'already_assigned'
  | 'no_free_hours'
  | 'below_min_hours'
  | 'hours_unknown';

interface Check {
  key: CheckKey;
  state: 'pass' | 'fail' | 'unknown';
  detail: CheckDetail;
}

export function freeHours(
  expert: Pick<ExpertFacts, 'weeklyHours' | 'assignedHours'>,
): number | null {
  const { weeklyHours, assignedHours } = expert;
  if (weeklyHours !== null) checkNumber(weeklyHours, 0, 168, true);
  let available = weeklyHours;
  for (const hours of assignedHours) {
    if (hours === null) {
      available = null;
    } else {
      checkNumber(hours, 1, 168, true);
      if (available !== null) available -= hours;
    }
  }
  return available;
}

function binaryCheck(key: CheckKey, passed: boolean, failure: CheckDetail): Check {
  return { key, state: passed ? 'pass' : 'fail', detail: passed ? 'ok' : failure };
}

function checkHours(hours: number | null, minimum: number | undefined): Check {
  if (hours === null) {
    return {
      key: 'hours',
      state: minimum === undefined ? 'pass' : 'unknown',
      detail: 'hours_unknown',
    };
  }
  if (hours <= 0) return binaryCheck('hours', false, 'no_free_hours');
  return binaryCheck('hours', minimum === undefined || hours >= minimum, 'below_min_hours');
}

export function checkEligibility(
  project: ProjectFacts,
  expert: ExpertFacts,
): { group: MatchGroup; freeHours: number | null; checks: Check[] } {
  const hours = freeHours(expert);
  const minimum = project.requirements.find((rule) => rule.kind === 'min_weekly_hours')?.value;
  if (minimum !== undefined) checkNumber(minimum, 1, 80, true);
  const checks = [
    binaryCheck('account', expert.accountActive, 'account_inactive'),
    binaryCheck('pool', expert.poolActive, 'pool_inactive'),
    binaryCheck('already_assigned', !expert.assignedHere, 'already_assigned'),
    checkHours(hours, minimum),
  ];
  const group = checks.some((check) => check.state === 'fail')
    ? 'excluded'
    : checks.some((check) => check.state === 'unknown')
      ? 'needs_checking'
      : 'ranked';
  return { group, freeHours: hours, checks };
}
