import type { Env } from '@aptura/config';
import { assessmentResults, type Db, type StepKind } from '@aptura/db';
import type { MatchingService, Ports, StepRunner } from '@aptura/ports';
import type { CvContracts } from './contracts/cv.js';
import type { AssessmentResults } from './contracts/results.js';
import type { StaffingService } from './contracts/staffing.js';
import { createAssessmentRunners } from './modules/assessments/step-runner.js';
import { cvContracts } from './modules/experts/cv-service.js';
import { createMatchingService } from './modules/matching/service.js';
import { createOnboardingRunners } from './modules/onboarding/step-runner.js';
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
  matching: MatchingService;
  assessmentResults: AssessmentResults;
  cv: CvContracts;
  staffing: StaffingService;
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
  return {
    matching: createMatchingService(deps),
    assessmentResults,
    cv: cvContracts,
    staffing: createStaffingService(deps.db),
    stepRunners,
  };
}
