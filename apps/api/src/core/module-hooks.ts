import type { Db } from '@aptura/db';
import type { AppDeps } from '../deps.js';
import type { moduleJobs } from '../registry.js';
import { hooks as applications } from '../modules/applications/hooks.js';
import { hooks as assessments } from '../modules/assessments/hooks.js';
import { hooks as experts } from '../modules/experts/hooks.js';
import { hooks as integrity } from '../modules/integrity/hooks.js';
import { hooks as jobs } from '../modules/jobs/hooks.js';
import { hooks as matching } from '../modules/matching/hooks.js';
import { hooks as notifications } from '../modules/notifications/hooks.js';
import { hooks as onboarding } from '../modules/onboarding/hooks.js';
import { hooks as outreach } from '../modules/outreach/hooks.js';
import { hooks as payouts } from '../modules/payouts/hooks.js';
import { hooks as profiles } from '../modules/profiles/hooks.js';
import { hooks as projects } from '../modules/projects/hooks.js';
import { hooks as quality } from '../modules/quality/hooks.js';
import { hooks as search } from '../modules/search/hooks.js';
import { hooks as staffing } from '../modules/staffing/hooks.js';
import { OBJECT_CLEANUP_SCHEDULE, objectCleanupRun } from './cleanup.js';
import {
  validateErasureHooks,
  validateHookNames,
  validateRecoveryHooks,
  type DemoCv,
  type ModuleHooks,
} from './hooks.js';

/** Static imports also discover hooks in the worker's single-file production bundle. */
const modules = {
  applications,
  assessments,
  experts,
  integrity,
  jobs,
  matching,
  notifications,
  onboarding,
  outreach,
  payouts,
  profiles,
  projects,
  quality,
  search,
  staffing,
} satisfies Record<keyof typeof moduleJobs, ModuleHooks>;

const parts = Object.values(modules);
const recoveryHooks = [
  {
    ...OBJECT_CLEANUP_SCHEDULE,
    bind: ({ ports }: Pick<AppDeps, 'ports'>) => objectCleanupRun(ports.blob),
  },
  ...parts.flatMap(({ recovery }) => recovery ?? []),
];
export const erasureHooks = parts.flatMap(({ erasure }) => erasure ?? []);
const demoHooks = parts.flatMap(({ demo }) => demo ?? []);

export function validateModuleHooks() {
  validateHookNames([...recoveryHooks, ...erasureHooks, ...demoHooks]);
  validateRecoveryHooks(recoveryHooks);
  validateErasureHooks(erasureHooks);
}

export function bindRecoveryHooks(deps: Pick<AppDeps, 'env' | 'ports' | 'seams'>) {
  validateModuleHooks();
  return recoveryHooks
    .filter((hook) => !('enabled' in hook) || hook.enabled === undefined || hook.enabled(deps.env))
    .map(({ bind, ...schedule }) => {
      const { name, intervalMs, batchSize } = schedule;
      return { name, intervalMs, batchSize, run: bind(deps) };
    });
}

export function bindDemoHooks(
  db: Db,
  readCoreDemoCvs: () => Promise<readonly DemoCv[]>,
  env?: AppDeps['env'],
) {
  validateModuleHooks();
  return demoHooks.map(({ name, bind }) => ({
    name,
    ...bind({ db, readCoreDemoCvs, ...(env === undefined ? {} : { env }) }),
  }));
}
