import type { Env } from '@aptura/config';
import { assessmentResults, type Db, type StepKind } from '@aptura/db';
import type { MatchingService, Ports, StepRunner } from '@aptura/ports';
import {
  ignoreTermsChanged,
  type ProjectAgreements,
  type TermsChanged,
} from './contracts/agreements.js';
import type { ApplicationLifecycle } from './contracts/application-lifecycle.js';
import type { AttemptCutoff } from './contracts/attempt-cutoff.js';
import type {
  AssessmentAccess,
  AttemptOpsActions,
  AttemptProgressReader,
} from './contracts/attempts.js';
import { assessmentAccess } from './modules/applications/access.js';
import { applicationLifecycle } from './modules/applications/lifecycle.js';
import { closeAtCutoff } from './modules/assessments/lifecycle.js';
import { createAttemptOpsActions } from './modules/assessments/ops-actions.js';
import { createAttemptProgressReader } from './modules/assessments/progress.js';
import type { CvContracts } from './contracts/cv.js';
import type { AssessmentResults } from './contracts/results.js';
import type { StaffingService } from './contracts/staffing.js';
import { createAssessmentRunners } from './modules/assessments/step-runner.js';
import { cvContracts } from './modules/experts/cv-service.js';
import { createMatchingService } from './modules/matching/service.js';
import { createOnboardingRunners } from './modules/onboarding/step-runner.js';
import { projectAgreements } from './modules/staffing/consent.js';
import { createStaffingService } from './modules/staffing/service.js';

/*
 * The services one strand offers the others, as `ctx.seams` in procedures and
 * job handlers. The worker loads this file too, so import service files here,
 * never a module's `index.ts` or `router.ts`.
 */

export interface SeamDeps {
  db: Db;
  ports: Omit<Ports, 'queue' | 'dedupe'>;
  env: Env;
}

export interface Seams {
  applicationLifecycle: ApplicationLifecycle;
  matching: MatchingService;
  assessmentResults: AssessmentResults;
  assessmentAccess: AssessmentAccess;
  attemptProgress: AttemptProgressReader;
  attemptOpsActions: AttemptOpsActions;
  attemptCutoff: AttemptCutoff;
  cv: CvContracts;
  staffing: StaffingService;
  projectAgreements: ProjectAgreements;
  offerTermsChanged: TermsChanged;
  /** By step kind. `cv` and `details` are plain forms and have no runner. */
  stepRunners: ReadonlyMap<StepKind, StepRunner>;
}

export function createSeams(deps: SeamDeps): Seams {
  const stepRunners = new Map<StepKind, StepRunner>();
  for (const runner of [...createAssessmentRunners(deps), ...createOnboardingRunners(deps)]) {
    if (stepRunners.has(runner.kind)) {
      throw new Error(`there are two step runners for "${runner.kind}"`);
    }
    stepRunners.set(runner.kind, runner);
  }
  const attemptProgress = createAttemptProgressReader(assessmentAccess);
  return {
    applicationLifecycle,
    matching: createMatchingService(deps),
    assessmentResults,
    cv: cvContracts,
    staffing: createStaffingService(deps.db),
    projectAgreements,
    // ONLY for made-up data, and not reviewed. This does nothing when an offer
    // is accepted. Each application has at most one offer, but an expert can
    // accept offers on other applications before, during or after signing.
    // Signing reads the offers again before it's sent. Later offers aren't
    // added to it, and these cases still need race tests. Keep replacing,
    // withdrawing and closing off. See docs/known-issues-offers.md.
    offerTermsChanged: ignoreTermsChanged,
    stepRunners,
    assessmentAccess,
    attemptProgress,
    attemptOpsActions: createAttemptOpsActions(assessmentAccess),
    attemptCutoff: {
      closeIfDue: (tx, input) => closeAtCutoff(tx, assessmentAccess, input),
    },
  };
}
