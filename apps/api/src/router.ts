import { authRouter } from './core/auth/router.js';
import { fakeProvidersRouter } from './core/fake-providers/router.js';
import { systemRouter } from './core/provider-modes.js';
import { filesRouter } from './core/files/router.js';
import { applicationsRouter } from './modules/applications/index.js';
import { assessmentsRouter } from './modules/assessments/index.js';
import { expertsRouter } from './modules/experts/index.js';
import { integrityRouter } from './modules/integrity/index.js';
import { jobsRouter } from './modules/jobs/index.js';
import { matchingRouter } from './modules/matching/index.js';
import { notificationsRouter } from './modules/notifications/index.js';
import { onboardingRouter } from './modules/onboarding/index.js';
import { outreachRouter } from './modules/outreach/index.js';
import { payoutsRouter } from './modules/payouts/index.js';
import { profilesRouter } from './modules/profiles/index.js';
import { projectsRouter } from './modules/projects/index.js';
import { callsRouter } from './modules/projects/calls.js';
import { qualityRouter } from './modules/quality/index.js';
import { searchRouter } from './modules/search/index.js';
import { staffingRouter } from './modules/staffing/index.js';
import type { Env } from '@aptura/config';
import { sequencesRouter } from './modules/outreach/sequences/router.js';
import { router } from './trpc.js';

/** Every module is already here: add procedures in the module's own `router.ts`. */
const routes = {
  auth: authRouter,
  files: filesRouter,
  fakeProviders: fakeProvidersRouter,
  system: systemRouter,

  // Strand 1
  jobs: jobsRouter,
  applications: applicationsRouter,
  onboarding: onboardingRouter,
  projects: projectsRouter,
  calls: callsRouter,
  staffing: staffingRouter,
  experts: expertsRouter,

  // Strand 2
  profiles: profilesRouter,
  matching: matchingRouter,
  search: searchRouter,
  quality: qualityRouter,

  // Strand 3
  assessments: assessmentsRouter,
  notifications: notificationsRouter,
  integrity: integrityRouter,

  // Outbound sourcing
  outreach: outreachRouter,

  // Payouts
  payouts: payoutsRouter,
};

/** Every procedure, including the flagged ones. Clients are typed against this. */
export const appRouter = router({
  ...routes,
  // Outreach sequences and the template builder: mounted only with OUTREACH_SEQUENCES=on.
  sequences: sequencesRouter,
});

/** The router without flagged procedures: OUTREACH_SEQUENCES=off registers none of them. */
const baseRouter = router(routes);

export type AppRouter = typeof appRouter;

/** The router the server mounts for these settings. */
export function appRouterFor(env: Pick<Env, 'OUTREACH_SEQUENCES'>): AppRouter {
  // Same procedures minus `sequences.*`; a call to one gets tRPC's NOT_FOUND.
  return env.OUTREACH_SEQUENCES === 'on' ? appRouter : (baseRouter as unknown as AppRouter);
}
