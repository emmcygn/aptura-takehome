import { authRouter } from './core/auth/router.js';
import { fakeProvidersRouter } from './core/fake-providers/router.js';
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
import { qualityRouter } from './modules/quality/index.js';
import { searchRouter } from './modules/search/index.js';
import { staffingRouter } from './modules/staffing/index.js';
import { router } from './trpc.js';

/** Every module is already here: add procedures in the module's own `router.ts`. */
export const appRouter = router({
  auth: authRouter,
  files: filesRouter,
  fakeProviders: fakeProvidersRouter,

  // Strand 1
  jobs: jobsRouter,
  applications: applicationsRouter,
  onboarding: onboardingRouter,
  projects: projectsRouter,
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
});

export type AppRouter = typeof appRouter;
